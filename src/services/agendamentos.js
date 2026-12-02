'use strict';
const { get, run, all, tx } = require('../db');
const U = require('../util');
const config = require('./config');
const agenda = require('./agenda');
const penalidades = require('./penalidades');
const comprovante = require('./comprovante');

class RegraError extends Error {
  constructor(msg, extra) { super(msg); this.regra = true; Object.assign(this, extra); }
}

function novoProtocolo() {
  const ano = new Date().getFullYear();
  const r = get("SELECT COUNT(*) AS n FROM agendamentos WHERE protocolo LIKE ?", `TH-${ano}-%`);
  return `TH-${ano}-${String(r.n + 1).padStart(5, '0')}`;
}

function verificarPenalidade(fornecedor) {
  const p = penalidades.ativaPorCnpj(fornecedor.cnpj);
  if (p) {
    throw new RegraError(
      `O fornecedor ${fornecedor.razao_social} (CNPJ ${U.formatCnpj(fornecedor.cnpj)}) está penalizado até ${U.dataBr(p.fim)} e não pode receber novos agendamentos.`,
      { penalidade: p },
    );
  }
}

const CAMPOS = ['tema', 'categoria', 'descricao', 'objetivo', 'conteudo', 'produtos', 'marca'];
function validarDados(d) {
  const erros = [];
  for (const c of ['tema', 'categoria', 'descricao', 'objetivo', 'conteudo']) {
    if (!String(d[c] || '').trim()) erros.push(`Preencha o campo ${c === 'conteudo' ? 'conteúdo programático' : c === 'descricao' ? 'descrição' : c === 'objetivo' ? 'objetivo do treinamento' : c}.`);
  }
  if (d.categoria && !config.categorias().includes(d.categoria)) erros.push('Categoria inválida.');
  return erros;
}

/** Quantidade de turmas escolhida, limitada ao que a janela oferece (padrão: todas). */
function turmasValidas(turmas, janela) {
  const n = parseInt(turmas, 10);
  return n >= 1 && n <= janela.qtd_turmas ? n : janela.qtd_turmas;
}

function inserir({ janelaId, fornecedorId, compradorId, dados, turmas, reagendadoDe = null }) {
  const r = run(
    `INSERT INTO agendamentos (protocolo, janela_id, fornecedor_id, comprador_id, tema, categoria, descricao, objetivo, conteudo, produtos, marca,
                               aceite_em, consulta_token, reagendado_de, turmas_escolhidas)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now','localtime'), ?, ?, ?)`,
    novoProtocolo(), janelaId, fornecedorId, compradorId,
    ...CAMPOS.map((c) => String(dados[c] || '').trim() || null), U.token(18), reagendadoDe, turmas,
  );
  return Number(r.lastInsertRowid);
}

/**
 * Cria a reserva de forma transacional: revalida disponibilidade e penalidade dentro da
 * transação, e o índice único do banco impede duas reservas ativas na mesma janela.
 */
function criar({ compradorId, fornecedorId, janelaId, dados, criadoPor, turmas }) {
  const erros = validarDados(dados);
  if (erros.length) throw new RegraError(erros.join(' '));
  try {
    return tx(() => {
      const fornecedor = get('SELECT * FROM fornecedores WHERE id = ?', fornecedorId);
      if (!fornecedor) throw new RegraError('Fornecedor não encontrado.');
      verificarPenalidade(fornecedor);
      const janela = agenda.janelaComAgendamento(janelaId);
      if (!agenda.reservavel(janela)) {
        if (janela && !janela.ag_id && agenda.diaOcupado(janela.filial_id, janela.data)) throw new RegraError('Já existe um fornecedor agendado nesta filial neste dia. Cada filial recebe apenas um fornecedor por dia. Escolha outra data.');
        throw new RegraError('Esta janela não está mais disponível. Escolha outra data ou horário.');
      }
      const id = inserir({ janelaId, fornecedorId, compradorId, dados, turmas: turmasValidas(turmas, janela) });
      comprovante.emitir(id, { motivo: 'Emissão inicial', usuarioId: criadoPor || compradorId });
      return id;
    });
  } catch (e) {
    if (/UNIQUE constraint failed: agendamentos.janela_id/.test(e.message)) {
      throw new RegraError('Esta janela acabou de ser reservada por outro comprador. Escolha outra opção.');
    }
    throw e;
  }
}

function buscar(id) {
  return comprovante.dadosAgendamento(id);
}

function horasAteInicio(ag) {
  return (U.parseDateTime(ag.data, ag.hora_inicio) - new Date()) / 3600000;
}

/** Classifica um cancelamento solicitado pelo comprador conforme a política vigente. */
function classificarCancelamento(ag) {
  const antecedencia = config.getInt('cancel_antecedencia_horas');
  const horas = horasAteInicio(ag);
  if (horas >= antecedencia) return 'no_prazo';
  if (ag.data === U.isoDate()) return 'no_dia';
  return 'fora_do_prazo';
}

function cancelarPeloComprador({ agendamentoId, comprador, motivo }) {
  if (!String(motivo || '').trim()) throw new RegraError('Informe o motivo do cancelamento.');
  return tx(() => {
    const ag = buscar(agendamentoId);
    if (!ag || ag.comprador_id !== comprador.id) throw new RegraError('Agendamento não encontrado.');
    if (!U.STATUS_ATIVOS.includes(ag.status)) throw new RegraError('Este agendamento não pode mais ser cancelado.');
    if (horasAteInicio(ag) <= 0) throw new RegraError('O treinamento já começou ou já ocorreu. Procure o RH.');
    const situacao = classificarCancelamento(ag);
    run(
      `UPDATE agendamentos SET status = 'cancelado_fornecedor', cancelado_em = datetime('now','localtime'), cancelado_por = ?,
              motivo_cancelamento = ?, cancelamento_situacao = ?, atualizado_em = datetime('now','localtime') WHERE id = ?`,
      comprador.id, motivo.trim(), situacao, ag.id,
    );
    let penalidade = null;
    const automatica = situacao === 'no_dia' || (situacao === 'fora_do_prazo' && config.getParam('penalidade_fora_prazo') === 'automatica');
    if (automatica) {
      penalidade = penalidades.aplicar({
        fornecedor: { id: ag.fornecedor_id, cnpj: ag.cnpj }, agendamentoId: ag.id,
        motivo: situacao === 'no_dia' ? 'Cancelamento no dia do treinamento' : 'Cancelamento fora do prazo mínimo',
        usuarioId: comprador.id,
      });
      run('UPDATE agendamentos SET cancelamento_situacao = ? WHERE id = ?', `${situacao}_penalizado`, ag.id);
    }
    comprovante.emitir(ag.id, { motivo: 'Cancelamento', usuarioId: comprador.id });
    return { ag, situacao, penalidade };
  });
}

function cancelarPeloRh({ agendamentoId, usuario, justificativa }) {
  if (!String(justificativa || '').trim()) throw new RegraError('Informe a justificativa do cancelamento.');
  return tx(() => {
    const ag = buscar(agendamentoId);
    if (!ag) throw new RegraError('Agendamento não encontrado.');
    if (!U.STATUS_ATIVOS.includes(ag.status)) throw new RegraError('Este agendamento não está ativo.');
    run(
      `UPDATE agendamentos SET status = 'cancelado_empresa', cancelado_em = datetime('now','localtime'), cancelado_por = ?,
              motivo_cancelamento = ?, cancelamento_situacao = 'administrativo', atualizado_em = datetime('now','localtime') WHERE id = ?`,
      usuario.id, justificativa.trim(), ag.id,
    );
    comprovante.emitir(ag.id, { motivo: 'Cancelamento administrativo', usuarioId: usuario.id });
    return ag;
  });
}

/** Reagendamento: sujeito ao prazo mínimo, à disponibilidade e às penalidades do fornecedor. */
function reagendar({ agendamentoId, usuario, novaJanelaId }) {
  try {
    return tx(() => {
      const ag = buscar(agendamentoId);
      const ehRh = usuario.perfil === 'rh';
      if (!ag || (!ehRh && ag.comprador_id !== usuario.id)) throw new RegraError('Agendamento não encontrado.');
      if (!U.STATUS_ATIVOS.includes(ag.status)) throw new RegraError('Apenas agendamentos ativos podem ser reagendados.');
      const antecedencia = config.getInt('cancel_antecedencia_horas');
      if (!ehRh && horasAteInicio(ag) < antecedencia) {
        throw new RegraError(`O reagendamento só é permitido com ${antecedencia}h de antecedência. Fora desse prazo, solicite o cancelamento.`);
      }
      if (Number(novaJanelaId) === ag.janela_id) throw new RegraError('Selecione uma janela diferente da atual.');
      verificarPenalidade({ razao_social: ag.razao_social, cnpj: ag.cnpj });
      const nova = agenda.janelaComAgendamento(novaJanelaId);
      if (!agenda.reservavel(nova, ag.id)) {
        if (nova && !nova.ag_id && agenda.diaOcupado(nova.filial_id, nova.data, ag.id)) throw new RegraError('Já existe um fornecedor agendado nesta filial neste dia. Escolha outra data.');
        throw new RegraError('A nova janela não está disponível.');
      }
      run(
        `UPDATE agendamentos SET status = 'reagendado', motivo_cancelamento = 'Reagendado', atualizado_em = datetime('now','localtime') WHERE id = ?`,
        ag.id,
      );
      const novoId = inserir({ janelaId: nova.id, fornecedorId: ag.fornecedor_id, compradorId: ag.comprador_id, dados: ag, turmas: turmasValidas(ag.turmas_escolhidas ?? ag.qtd_turmas, nova), reagendadoDe: ag.id });
      run('UPDATE agendamentos SET reagendado_para = ? WHERE id = ?', novoId, ag.id);
      comprovante.emitir(ag.id, { motivo: 'Reagendamento (versão anterior encerrada)', usuarioId: usuario.id });
      comprovante.emitir(novoId, { motivo: `Reagendamento do protocolo ${ag.protocolo}`, usuarioId: usuario.id });
      return { anterior: ag, novoId };
    });
  } catch (e) {
    if (/UNIQUE constraint failed/.test(e.message)) throw new RegraError('A nova janela acabou de ser reservada. Escolha outra.');
    throw e;
  }
}

function confirmar({ agendamentoId, usuario }) {
  return tx(() => {
    const ag = buscar(agendamentoId);
    if (!ag || ag.status !== 'agendado') throw new RegraError('Apenas agendamentos com status "Agendado" podem ser confirmados.');
    run("UPDATE agendamentos SET status = 'confirmado', atualizado_em = datetime('now','localtime') WHERE id = ?", ag.id);
    comprovante.emitir(ag.id, { motivo: 'Confirmação pelo RH', usuarioId: usuario.id });
    return ag;
  });
}

function registrarRealizacao({ agendamentoId, usuario, status, participantes, treinador, observacoes }) {
  if (!['realizado', 'nao_compareceu'].includes(status)) throw new RegraError('Status de realização inválido.');
  return tx(() => {
    const ag = buscar(agendamentoId);
    if (!ag) throw new RegraError('Agendamento não encontrado.');
    if (!['agendado', 'confirmado', 'realizado', 'nao_compareceu'].includes(ag.status)) throw new RegraError('Agendamento cancelado ou reagendado.');
    if (ag.data > U.isoDate()) throw new RegraError('A realização só pode ser registrada a partir da data do treinamento.');
    const parts = status === 'realizado'
      ? Array.from({ length: ag.qtd_turmas }, (_, i) => Math.max(0, parseInt([].concat(participantes || [])[i], 10) || 0))
      : null;
    run(
      `UPDATE agendamentos SET status = ?, participantes = ?, treinador_realizado = ?, observacoes = ?, realizacao_por = ?,
              realizacao_em = datetime('now','localtime'), atualizado_em = datetime('now','localtime') WHERE id = ?`,
      status, parts ? JSON.stringify(parts) : null, String(treinador || '').trim() || null, String(observacoes || '').trim() || null, usuario.id, ag.id,
    );
    if (ag.status !== status) comprovante.emitir(ag.id, { motivo: `Registro de realização: ${U.STATUS_AGENDAMENTO[status]}`, usuarioId: usuario.id });
    return ag;
  });
}

/** Consulta com filtros (usada pela lista do RH, pelo comprador e pelos relatórios). */
function listar(f = {}) {
  const where = [];
  const p = [];
  if (f.compradorId) { where.push('a.comprador_id = ?'); p.push(f.compradorId); }
  if (f.status) {
    const st = [].concat(f.status);
    where.push(`a.status IN (${st.map(() => '?').join(',')})`); p.push(...st);
  }
  if (f.de) { where.push('j.data >= ?'); p.push(f.de); }
  if (f.ate) { where.push('j.data <= ?'); p.push(f.ate); }
  if (f.fornecedor) {
    where.push('(f.razao_social LIKE ? OR f.nome_fantasia LIKE ? OR f.cnpj LIKE ?)');
    p.push(`%${f.fornecedor}%`, `%${f.fornecedor}%`, `%${U.soDigitos(f.fornecedor) || f.fornecedor}%`);
  }
  if (f.fornecedorId) { where.push('a.fornecedor_id = ?'); p.push(f.fornecedorId); }
  if (f.comprador) { where.push('u.nome LIKE ?'); p.push(`%${f.comprador}%`); }
  if (f.marca) { where.push('(a.marca LIKE ? OR f.marca LIKE ?)'); p.push(`%${f.marca}%`, `%${f.marca}%`); }
  if (f.categoria) { where.push('a.categoria = ?'); p.push(f.categoria); }
  if (f.protocolo) { where.push('a.protocolo LIKE ?'); p.push(`%${f.protocolo}%`); }
  if (f.filialIds) where.push(require('./filiais').sqlIn('j.filial_id', f.filialIds));
  if (f.pendenteAnalise) { where.push("a.cancelamento_situacao = 'fora_do_prazo'"); }
  const rows = all(
    `SELECT a.*, j.data, j.hora_inicio, j.hora_fim, MIN(COALESCE(a.turmas_escolhidas, j.qtd_turmas), j.qtd_turmas) AS qtd_turmas, j.qtd_turmas AS janela_turmas, j.duracao_min, j.intervalo_min, j.capacidade, j.turno,
            f.razao_social, f.nome_fantasia, f.cnpj, f.marca AS fornecedor_marca, u.nome AS comprador_nome,
            j.filial_id, fl.nome AS filial_nome
       FROM agendamentos a
       JOIN janelas j ON j.id = a.janela_id
       LEFT JOIN filiais fl ON fl.id = j.filial_id
       JOIN fornecedores f ON f.id = a.fornecedor_id
       JOIN usuarios u ON u.id = a.comprador_id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY j.data ${f.ordem === 'asc' ? 'ASC' : 'DESC'}, j.hora_inicio`, ...p,
  );
  for (const r of rows) {
    U.ajustarTurmas(r);
    r.participantes_lista = r.participantes ? JSON.parse(r.participantes) : null;
    r.total_participantes = r.participantes_lista ? r.participantes_lista.reduce((a, b) => a + b, 0) : null;
  }
  if (f.minParticipantes) return rows.filter((r) => (r.total_participantes || 0) >= Number(f.minParticipantes));
  return rows;
}

module.exports = {
  RegraError, criar, buscar, cancelarPeloComprador, cancelarPeloRh, reagendar, confirmar, registrarRealizacao,
  listar, classificarCancelamento, horasAteInicio, validarDados, verificarPenalidade,
};
