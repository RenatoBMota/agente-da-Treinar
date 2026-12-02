'use strict';
const { all, get, run, tx } = require('../db');
const U = require('../util');
const { sqlIn } = require('./filiais');

const ATIVOS_SQL = "('agendado','confirmado','realizado','nao_compareceu')";

function janelaComAgendamento(id) {
  return get(
    `SELECT j.*, a.id AS ag_id, a.protocolo, a.status AS ag_status, a.comprador_id, a.tema,
            f.razao_social, f.nome_fantasia, f.cnpj, u.nome AS comprador_nome,
            fl.nome AS filial_nome, fl.cidade AS filial_cidade, fl.endereco AS filial_endereco
       FROM janelas j
       LEFT JOIN filiais fl ON fl.id = j.filial_id
       LEFT JOIN agendamentos a ON a.janela_id = j.id AND a.status IN ${ATIVOS_SQL}
       LEFT JOIN fornecedores f ON f.id = a.fornecedor_id
       LEFT JOIN usuarios u ON u.id = a.comprador_id
      WHERE j.id = ?`, id,
  );
}

/** Janelas da mesma filial que se sobrepõem ao horário (filiais diferentes podem ter o mesmo horário). */
function conflitos(data, horaInicio, horaFim, ignorarId = 0, filialId = null) {
  const ini = U.toMin(horaInicio);
  const fim = U.toMin(horaFim);
  if (filialId == null && ignorarId) filialId = (get('SELECT filial_id FROM janelas WHERE id = ?', ignorarId) || {}).filial_id;
  return all('SELECT * FROM janelas WHERE data = ? AND id <> ? AND filial_id IS ?', data, ignorarId, filialId ?? null)
    .filter((j) => ini < U.toMin(j.hora_fim) && U.toMin(j.hora_inicio) < fim);
}

/** Valida e normaliza os parâmetros de criação de disponibilidade. Retorna { erros, p }. */
function normalizarParametros(body, filiaisPermitidas = null) {
  const erros = [];
  const p = {
    filiais: [...new Set([].concat(body.filiais || []).map(Number))].filter((id) => !filiaisPermitidas || filiaisPermitidas.includes(id)),
    modo: body.modo === 'recorrente' ? 'recorrente' : 'unica',
    data: body.data,
    data_inicio: body.data_inicio,
    data_fim: body.data_fim,
    dias: [].concat(body.dias || []).map(Number).filter((n) => n >= 0 && n <= 6),
    turno: ['manha', 'tarde', 'noite'].includes(body.turno) ? body.turno : null,
    hora_inicio: body.hora_inicio,
    duracao: parseInt(body.duracao, 10),
    intervalo: parseInt(body.intervalo, 10) || 0,
    qtd_turmas: parseInt(body.qtd_turmas, 10),
    capacidade: parseInt(body.capacidade, 10),
    status: body.status === 'bloqueado' ? 'bloqueado' : 'disponivel',
    pular_feriados: body.pular_feriados !== '0',
  };
  const reData = /^\d{4}-\d{2}-\d{2}$/;
  if (p.modo === 'unica' && !reData.test(p.data || '')) erros.push('Informe a data.');
  if (p.modo === 'recorrente') {
    if (!reData.test(p.data_inicio || '') || !reData.test(p.data_fim || '')) erros.push('Informe o período (data inicial e final).');
    else if (p.data_fim < p.data_inicio) erros.push('A data final deve ser posterior à inicial.');
    else if ((U.parseDate(p.data_fim) - U.parseDate(p.data_inicio)) / 86400000 > 366) erros.push('O período máximo é de 1 ano.');
    if (!p.dias.length) erros.push('Selecione ao menos um dia da semana.');
  }
  if (!p.filiais.length) erros.push('Selecione ao menos uma filial.');
  if (!p.turno) erros.push('Selecione o turno.');
  if (!/^\d{2}:\d{2}$/.test(p.hora_inicio || '')) erros.push('Informe o horário inicial.');
  if (!(p.duracao >= 10 && p.duracao <= 600)) erros.push('Duração deve estar entre 10 e 600 minutos.');
  if (!(p.intervalo >= 0 && p.intervalo <= 240)) erros.push('Intervalo inválido.');
  if (!(p.qtd_turmas >= 1 && p.qtd_turmas <= 10)) erros.push('Quantidade de turmas deve estar entre 1 e 10.');
  if (!(p.capacidade >= 1 && p.capacidade <= 500)) erros.push('Capacidade inválida.');
  if (!erros.length) {
    p.hora_fim = U.horaFim(p.hora_inicio, p.duracao, p.intervalo, p.qtd_turmas);
    if (U.toMin(p.hora_fim) > 24 * 60) erros.push('As turmas ultrapassam a meia-noite.');
  }
  return { erros, p };
}

/** Gera a prévia das datas que serão criadas, apontando feriados, conflitos e datas passadas. */
function previa(p) {
  const datas = [];
  if (p.modo === 'unica') datas.push(p.data);
  else {
    for (let d = p.data_inicio; d <= p.data_fim; d = U.addDays(d, 1)) {
      if (p.dias.includes(U.parseDate(d).getDay())) datas.push(d);
    }
  }
  const hoje = U.isoDate();
  const nomes = Object.fromEntries(all('SELECT id, nome FROM filiais').map((f) => [f.id, f.nome]));
  return datas.flatMap((data) => p.filiais.map((filialId) => ({ data, filialId }))).map(({ data, filialId }) => {
    const item = { data, diaSemana: U.diaSemana(data), filial_id: filialId, filial_nome: nomes[filialId], situacao: 'ok', detalhe: '' };
    const feriado = get('SELECT * FROM feriados WHERE data = ?', data);
    const conf = conflitos(data, p.hora_inicio, p.hora_fim, 0, filialId);
    if (data < hoje) { item.situacao = 'passado'; item.detalhe = 'Data já passou'; }
    else if (conf.length) { item.situacao = 'conflito'; item.detalhe = `Conflita com janela ${U.hBr(conf[0].hora_inicio)}–${U.hBr(conf[0].hora_fim)}`; }
    else if (feriado && p.pular_feriados) { item.situacao = 'feriado'; item.detalhe = `Feriado: ${feriado.descricao}`; }
    return item;
  });
}

function criar(p, usuarioId) {
  const itens = previa(p).filter((i) => i.situacao === 'ok');
  const lote = itens.length > 1 ? U.token(8) : null;
  return tx(() => {
    const ids = [];
    for (const it of itens) {
      // revalida dentro da transação para evitar sobreposição criada em paralelo
      if (conflitos(it.data, p.hora_inicio, p.hora_fim, 0, it.filial_id).length) continue;
      const r = run(
        `INSERT INTO janelas (filial_id, data, turno, hora_inicio, hora_fim, duracao_min, intervalo_min, qtd_turmas, capacidade, status, lote, criado_por)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        it.filial_id, it.data, p.turno, p.hora_inicio, p.hora_fim, p.duracao, p.intervalo, p.qtd_turmas, p.capacidade, p.status, lote, usuarioId,
      );
      ids.push(Number(r.lastInsertRowid));
    }
    return { ids, lote };
  });
}

/**
 * Regra: em cada filial, apenas um fornecedor por dia. Retorna o agendamento ativo que já ocupa
 * o dia naquela filial (ignorando, no reagendamento, o próprio agendamento que está sendo movido).
 */
function diaOcupado(filialId, data, ignorarAgId = 0) {
  return get(
    `SELECT a.id, a.protocolo FROM agendamentos a JOIN janelas j ON j.id = a.janela_id
      WHERE j.filial_id IS ? AND j.data = ? AND a.status IN ${ATIVOS_SQL} AND a.id <> ? LIMIT 1`,
    filialId ?? null, data, ignorarAgId || 0,
  ) || null;
}

/**
 * Uma janela pode ser reservada se estiver disponível, sem reserva ativa, ainda não tiver começado
 * e não houver outro fornecedor agendado no mesmo dia e filial.
 */
function reservavel(j, ignorarAgId = 0) {
  if (!j || j.status !== 'disponivel' || j.ag_id) return false;
  if (U.parseDateTime(j.data, j.hora_inicio) <= new Date()) return false;
  return !diaOcupado(j.filial_id, j.data, ignorarAgId);
}

function situacaoJanela(j) {
  if (j.status === 'bloqueado') return 'bloqueado';
  if (j.ag_id) return 'agendado';
  if (U.parseDateTime(j.data, j.hora_inicio) <= new Date()) return 'encerrado';
  return 'disponivel';
}

/**
 * Monta o calendário mensal. Para o comprador, janelas bloqueadas não aparecem e
 * reservas de outros compradores aparecem apenas como "Ocupado".
 */
function calendarioMes(ano, mes, { perfil, usuarioId, filialIds, ignorarAgId = 0 }) {
  const primeiro = new Date(ano, mes - 1, 1);
  const ultimo = new Date(ano, mes, 0);
  const inicio = U.isoDate(primeiro);
  const fim = U.isoDate(ultimo);
  const janelas = all(
    `SELECT j.*, a.id AS ag_id, a.protocolo, a.status AS ag_status, a.comprador_id, a.tema,
            f.razao_social, f.nome_fantasia, fl.nome AS filial_nome
       FROM janelas j
       JOIN filiais fl ON fl.id = j.filial_id
       LEFT JOIN agendamentos a ON a.janela_id = j.id AND a.status IN ${ATIVOS_SQL}
       LEFT JOIN fornecedores f ON f.id = a.fornecedor_id
      WHERE j.data BETWEEN ? AND ? ${filialIds ? `AND ${sqlIn('j.filial_id', filialIds)}` : ''}
      ORDER BY j.data, j.hora_inicio, fl.nome`, inicio, fim,
  );
  const feriados = Object.fromEntries(all('SELECT data, descricao FROM feriados WHERE data BETWEEN ? AND ?', inicio, fim).map((f) => [f.data, f.descricao]));
  // Dias de cada filial que já têm um fornecedor agendado (1 fornecedor por dia e filial)
  const ocupados = new Set(janelas.filter((j) => j.ag_id && j.ag_id !== ignorarAgId).map((j) => `${j.filial_id}|${j.data}`));
  const porDia = {};
  for (const j of janelas) {
    j.situacao = situacaoJanela(j);
    if (j.situacao === 'disponivel' && ocupados.has(`${j.filial_id}|${j.data}`)) j.situacao = 'dia_ocupado';
    j.turmas = U.turmasDaJanela(j);
    if (perfil === 'comprador') {
      if (j.situacao === 'bloqueado' || j.situacao === 'dia_ocupado') continue;
      j.propria = j.comprador_id === usuarioId;
      if (j.ag_id && !j.propria) { j.razao_social = null; j.nome_fantasia = null; j.tema = null; j.protocolo = null; }
    }
    (porDia[j.data] ||= []).push(j);
  }
  const hoje = U.isoDate();
  const semanas = [];
  let semana = new Array(primeiro.getDay()).fill(null);
  for (let d = 1; d <= ultimo.getDate(); d++) {
    const data = U.isoDate(new Date(ano, mes - 1, d));
    const js = porDia[data] || [];
    const livres = js.filter((j) => j.situacao === 'disponivel').length;
    const ocupadas = js.filter((j) => j.situacao === 'agendado').length;
    const bloqueadas = js.filter((j) => j.situacao === 'bloqueado').length;
    let status = null;
    if (js.length) {
      if (data < hoje) status = 'passado';
      else if (livres === js.length) status = 'disponivel';
      else if (livres > 0) status = 'reduzida';
      else if (bloqueadas === js.length) status = 'bloqueado';
      else if (ocupadas > 0 && ocupadas === js.length) status = perfil === 'rh' ? 'agendado' : 'lotado';
      else status = 'lotado';
    }
    semana.push({ dia: d, data, janelas: js, livres, status, hoje: data === hoje, feriado: feriados[data] || null });
    if (semana.length === 7) { semanas.push(semana); semana = []; }
  }
  if (semana.length) { while (semana.length < 7) semana.push(null); semanas.push(semana); }
  return { ano, mes, nomeMes: U.MESES[mes - 1], semanas, anterior: navMes(ano, mes, -1), proximo: navMes(ano, mes, 1) };
}

function navMes(ano, mes, delta) {
  const d = new Date(ano, mes - 1 + delta, 1);
  return { ano: d.getFullYear(), mes: d.getMonth() + 1 };
}

function janelasDisponiveisNoDia(data, filialIds = null, ignorarAgId = 0) {
  return all(
    `SELECT j.*, a.id AS ag_id, fl.nome AS filial_nome, fl.cidade AS filial_cidade FROM janelas j
       JOIN filiais fl ON fl.id = j.filial_id
       LEFT JOIN agendamentos a ON a.janela_id = j.id AND a.status IN ${ATIVOS_SQL}
      WHERE j.data = ? ${filialIds ? `AND ${sqlIn('j.filial_id', filialIds)}` : ''} ORDER BY j.hora_inicio, fl.nome`, data,
  ).filter((j) => reservavel(j, ignorarAgId)).map((j) => ({ ...j, turmas: U.turmasDaJanela(j) }));
}

module.exports = {
  ATIVOS_SQL, janelaComAgendamento, conflitos, diaOcupado, normalizarParametros, previa, criar, reservavel, situacaoJanela,
  calendarioMes, janelasDisponiveisNoDia,
};
