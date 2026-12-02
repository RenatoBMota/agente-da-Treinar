'use strict';
const express = require('express');
const bcrypt = require('bcryptjs');
const crypto = require('node:crypto');
const { all, get, run, tx } = require('../db');
const U = require('../util');
const config = require('../services/config');
const agenda = require('../services/agenda');
const ags = require('../services/agendamentos');
const fornecedores = require('../services/fornecedores');
const penalidades = require('../services/penalidades');
const comprovante = require('../services/comprovante');
const notificacoes = require('../services/notificacoes');
const indicadores = require('../services/indicadores');
const email = require('../services/email');
const { audit, ACOES } = require('../services/auditoria');
const { enviarPdf, mesDaQuery, reemitir } = require('./compartilhado');
const { encerrarSessoes, permissaoPorRota } = require('../middleware');
const permissoes = require('../services/permissoes');
const filiais = require('../services/filiais');

const r = express.Router();

/** Qual permissão cada rota do RH exige (null = liberada; '__negado' = rota desconhecida). */
function permissaoDaRota(metodo, caminho) {
  const [a, b, c] = caminho.split('/').filter(Boolean);
  switch (a) {
    case undefined: return null; // dashboard: redireciona se o usuário não puder vê-lo
    case 'agendar': return 'rh.agendar';
    case 'calendario': return 'rh.calendario';
    case 'disponibilidade': return 'rh.disponibilidade';
    case 'janelas':
      if (!c) return ['rh.calendario', 'rh.disponibilidade', 'rh.bloqueios'];
      return ['bloquear', 'desbloquear'].includes(c) ? 'rh.bloqueios' : 'rh.disponibilidade';
    case 'bloqueios': return 'rh.bloqueios';
    case 'agendamentos':
      if (c === 'realizacao') return 'rh.realizacao';
      if (c === 'analise') return 'rh.penalidades';
      if (metodo === 'GET' && c !== 'reagendar') return ['rh.agendamentos.ver', 'rh.realizacao', 'rh.penalidades'];
      return 'rh.agendamentos.gerenciar';
    case 'realizacao': return 'rh.realizacao';
    case 'fornecedores':
      if (c === 'penalidade') return 'rh.penalidades';
      return c === 'editar' || b === 'novo' ? 'rh.fornecedores.editar' : ['rh.fornecedores.ver', 'rh.penalidades'];
    case 'penalidades': return 'rh.penalidades';
    case 'solicitacoes': return 'rh.solicitacoes';
    case 'usuarios': return ['permissoes', 'perfil'].includes(c) ? 'rh.permissoes' : 'rh.usuarios';
    case 'perfis': return 'rh.permissoes';
    case 'relatorios': case 'relatorios.csv': return 'rh.relatorios';
    case 'configuracoes': return 'rh.configuracoes';
    case 'auditoria': return 'rh.auditoria';
    default: return '__negado';
  }
}
r.use(permissaoPorRota(permissaoDaRota));

// Novo agendamento (em nome de um comprador) e novo fornecedor: mesmo assistente do comprador
require('./assistente').montar(r, { area: 'rh' });
const esc = email.esc;
const naoEncontrado = (res, msg = 'Registro não encontrado.') => res.status(404).render('erro', { titulo: 'Não encontrado', mensagem: msg });
const id = (req) => parseInt(req.params.id, 10);
/** Filtro de filial da página (?filial=) já limitado às filiais do usuário. */
const filtroFilial = (req, valor = req.query.filial) => filiais.filtro(req.user, valor);
const semAcesso = (res) => res.status(403).render('erro', { titulo: 'Acesso negado', mensagem: 'Este registro pertence a uma filial que você não acessa.' });

// ======================= Dashboard =======================
r.get('/', (req, res) => {
  if (!req.user.permissoes.has('rh.dashboard')) {
    const destino = permissoes.primeiraPagina(req.user, req.user.permissoes);
    if (destino && destino !== '/rh') return res.redirect(destino);
    return res.status(403).render('erro', { titulo: 'Sem permissões', mensagem: 'Seu perfil ainda não tem nenhuma função liberada. Procure o administrador do RH.' });
  }
  const ff = filtroFilial(req);
  res.render('rh/dashboard', { titulo: 'Dashboard', k: indicadores.dashboard(ff.escopo), ff });
});

// ======================= Calendário =======================
r.get('/calendario', (req, res) => {
  const { ano, mes, dia } = mesDaQuery(req.query);
  const ff = filtroFilial(req);
  const cal = agenda.calendarioMes(ano, mes, { perfil: 'rh', filialIds: ff.escopo });
  cal.multi = ff.multi;
  const infoDia = dia ? cal.semanas.flat().find((d) => d && d.data === dia) : null;
  res.render('rh/calendario', { titulo: 'Calendário', cal, dia, infoDia, ff, base: ff.valor ? `/rh/calendario?filial=${ff.valor}` : '/rh/calendario', ano, mes });
});

// ======================= Disponibilidade =======================
r.get('/disponibilidade', (req, res) => {
  const de = /^\d{4}-\d{2}-\d{2}$/.test(req.query.de || '') ? req.query.de : U.isoDate();
  const ate = /^\d{4}-\d{2}-\d{2}$/.test(req.query.ate || '') ? req.query.ate : U.addDays(de, 90);
  const situacao = req.query.situacao || '';
  const ff = filtroFilial(req);
  const lista = all(
    `SELECT j.*, a.id AS ag_id, a.protocolo, f.razao_social, f.nome_fantasia, fl.nome AS filial_nome FROM janelas j
       JOIN filiais fl ON fl.id = j.filial_id
       LEFT JOIN agendamentos a ON a.janela_id = j.id AND a.status IN ${agenda.ATIVOS_SQL}
       LEFT JOIN fornecedores f ON f.id = a.fornecedor_id
      WHERE j.data BETWEEN ? AND ? ${ff.escopo ? `AND ${filiais.sqlIn('j.filial_id', ff.escopo)}` : ''} ORDER BY j.data, j.hora_inicio, fl.nome`, de, ate,
  ).map((j) => ({ ...j, situacao: agenda.situacaoJanela(j) })).filter((j) => !situacao || j.situacao === situacao);
  res.render('rh/disponibilidade', { titulo: 'Disponibilidade', lista, de, ate, situacao, ff });
});

function padroesForm(req) {
  const query = req.query;
  const c = config.getAll();
  const minhas = filiais.doUsuario(req.user);
  const pre = minhas.find((f) => f.id === parseInt(query.filial, 10));
  return {
    filiais: pre ? [pre.id] : minhas.length === 1 ? [minhas[0].id] : [],
    modo: query.modo || 'unica', data: query.data || '', data_inicio: '', data_fim: '', dias: [4],
    turno: c.padrao_turno, hora_inicio: c.padrao_hora_inicio, duracao: c.padrao_duracao, intervalo: c.padrao_intervalo,
    qtd_turmas: c.padrao_qtd_turmas, capacidade: c.padrao_capacidade, status: 'disponivel', pular_feriados: true,
  };
}

/** Formulário de disponibilidade com as filiais que o usuário pode usar. */
function formDisponibilidade(req, res, p, erros = []) {
  if (erros.length) res.status(400);
  res.render('rh/disponibilidade-form', { titulo: 'Nova disponibilidade', p, erros, filiaisOpc: filiais.doUsuario(req.user) });
}
const minhasFiliais = (req) => filiais.doUsuario(req.user).map((f) => f.id);

r.get('/disponibilidade/nova', (req, res) => formDisponibilidade(req, res, padroesForm(req)));

r.post('/disponibilidade/previa', (req, res) => {
  const { erros, p } = agenda.normalizarParametros(req.body, minhasFiliais(req));
  if (erros.length) return formDisponibilidade(req, res, p, erros);
  const itens = agenda.previa(p);
  res.render('rh/disponibilidade-previa', { titulo: 'Prévia da disponibilidade', p, itens, turmas: U.turmasDaJanela({ hora_inicio: p.hora_inicio, duracao_min: p.duracao, intervalo_min: p.intervalo, qtd_turmas: p.qtd_turmas }) });
});

r.post('/disponibilidade/ajustar', (req, res) => {
  const { p } = agenda.normalizarParametros(req.body, minhasFiliais(req));
  formDisponibilidade(req, res, p);
});

r.post('/disponibilidade/criar', (req, res) => {
  const { erros, p } = agenda.normalizarParametros(req.body, minhasFiliais(req));
  if (erros.length) return formDisponibilidade(req, res, p, erros);
  const { ids, lote } = agenda.criar(p, req.user.id);
  audit(req, 'janela_criada', 'janela', ids[0] || null, { quantidade: ids.length, lote, modo: p.modo, horario: `${p.hora_inicio}-${p.hora_fim}`, filiais: p.filiais });
  req.flash(ids.length ? 'sucesso' : 'aviso', ids.length ? `${ids.length} janela(s) criada(s) com sucesso.` : 'Nenhuma janela foi criada (todas as datas tinham impedimento).');
  res.redirect('/rh/disponibilidade');
});

// ======================= Janelas: detalhe, edição, bloqueio =======================
const MOTIVOS_BLOQUEIO = ['Indisponibilidade de sala', 'Evento interno', 'Reunião corporativa', 'Manutenção da estrutura', 'Indisponibilidade da equipe', 'Outros imprevistos'];

/** Janela com dados completos; null se não existir ou for de uma filial que o usuário não acessa. */
function janelaDetalhe(jid, req) {
  const j = agenda.janelaComAgendamento(jid);
  if (!j || !filiais.podeAcessar(req.user, j.filial_id)) return null;
  j.situacao = agenda.situacaoJanela(j);
  j.turmas = U.turmasDaJanela(j);
  return j;
}

r.get('/janelas/:id', (req, res) => {
  const j = janelaDetalhe(id(req), req);
  if (!j) return naoEncontrado(res);
  const historico = all(
    `SELECT au.*, u.nome AS usuario_nome FROM auditoria au LEFT JOIN usuarios u ON u.id = au.usuario_id
      WHERE au.entidade = 'janela' AND au.entidade_id = ? ORDER BY au.em DESC`, j.id,
  );
  const todos = all('SELECT a.id, a.protocolo, a.status, f.razao_social FROM agendamentos a JOIN fornecedores f ON f.id = a.fornecedor_id WHERE a.janela_id = ? ORDER BY a.id DESC', j.id);
  res.render('rh/janela', { titulo: `Janela ${U.dataBr(j.data)}`, j, historico, todos, ACOES });
});

r.post('/janelas/:id/editar', (req, res) => {
  const j = janelaDetalhe(id(req), req);
  if (!j) return naoEncontrado(res);
  if (j.ag_id) { req.flash('erro', 'Não é possível editar uma janela com agendamento ativo. Cancele ou reagende a reserva antes.'); return res.redirect(`/rh/janelas/${j.id}`); }
  const { erros, p } = agenda.normalizarParametros({ ...req.body, filiais: [j.filial_id], modo: 'unica', data: j.data, status: j.status });
  if (!erros.length && agenda.conflitos(j.data, p.hora_inicio, p.hora_fim, j.id).length) erros.push('O novo horário conflita com outra janela do mesmo dia.');
  if (erros.length) { req.flash('erro', erros.join(' ')); return res.redirect(`/rh/janelas/${j.id}`); }
  run('UPDATE janelas SET turno = ?, hora_inicio = ?, hora_fim = ?, duracao_min = ?, intervalo_min = ?, qtd_turmas = ?, capacidade = ? WHERE id = ?',
    p.turno, p.hora_inicio, p.hora_fim, p.duracao, p.intervalo, p.qtd_turmas, p.capacidade, j.id);
  audit(req, 'janela_editada', 'janela', j.id, { de: `${j.hora_inicio}-${j.hora_fim}/${j.qtd_turmas}t/${j.capacidade}`, para: `${p.hora_inicio}-${p.hora_fim}/${p.qtd_turmas}t/${p.capacidade}` });
  req.flash('sucesso', 'Janela atualizada.');
  res.redirect(`/rh/janelas/${j.id}`);
});

r.get('/janelas/:id/bloquear', (req, res) => {
  const j = janelaDetalhe(id(req), req);
  if (!j) return naoEncontrado(res);
  if (j.status === 'bloqueado') return res.redirect(`/rh/janelas/${j.id}`);
  res.render('rh/janela-bloquear', { titulo: 'Bloquear janela', j, motivos: MOTIVOS_BLOQUEIO, erro: null });
});

r.post('/janelas/:id/bloquear', (req, res) => {
  const j = janelaDetalhe(id(req), req);
  if (!j) return naoEncontrado(res);
  const tipo = String(req.body.motivo_tipo || '');
  const texto = String(req.body.motivo_texto || '').trim();
  const motivo = tipo === 'Outros imprevistos' ? (texto ? `Outros imprevistos: ${texto}` : '') : [tipo, texto].filter(Boolean).join(' – ');
  const erro = (m) => res.status(400).render('rh/janela-bloquear', { titulo: 'Bloquear janela', j, motivos: MOTIVOS_BLOQUEIO, erro: m });
  if (j.ag_id && req.body.acao_reserva === 'manter') {
    req.flash('info', 'Bloqueio não realizado: a reserva foi mantida.');
    return res.redirect(`/rh/janelas/${j.id}`);
  }
  if (!MOTIVOS_BLOQUEIO.includes(tipo) || !motivo) return erro('Informe o motivo do bloqueio (para "Outros imprevistos", descreva o motivo).');
  let cancelou = null;
  try {
    tx(() => {
      const atual = agenda.janelaComAgendamento(j.id);
      if (atual.status === 'bloqueado') throw Object.assign(new Error('A janela já está bloqueada.'), { regra: true });
      if (atual.ag_id && U.STATUS_ATIVOS.includes(atual.ag_status)) {
        // Nunca bloqueia silenciosamente uma janela reservada: exige decisão explícita do RH
        if (req.body.acao_reserva !== 'cancelar') throw Object.assign(new Error('Esta janela possui agendamento. Confirme o cancelamento da reserva para bloquear.'), { regra: true });
        const just = String(req.body.justificativa || '').trim();
        if (!just) throw Object.assign(new Error('Informe a justificativa do cancelamento da reserva.'), { regra: true });
        run(`UPDATE agendamentos SET status = 'cancelado_empresa', cancelado_em = datetime('now','localtime'), cancelado_por = ?, motivo_cancelamento = ?,
                    cancelamento_situacao = 'administrativo', atualizado_em = datetime('now','localtime') WHERE id = ?`,
        req.user.id, `Bloqueio administrativo (${motivo}): ${just}`, atual.ag_id);
        comprovante.emitir(atual.ag_id, { motivo: 'Cancelamento por bloqueio administrativo', usuarioId: req.user.id });
        cancelou = atual;
      } else if (atual.ag_id) {
        throw Object.assign(new Error('Esta janela possui um treinamento já realizado/registrado e não pode ser bloqueada.'), { regra: true });
      }
      run("UPDATE janelas SET status = 'bloqueado', motivo_bloqueio = ?, bloqueado_por = ?, bloqueado_em = datetime('now','localtime') WHERE id = ?", motivo, req.user.id, j.id);
    });
  } catch (e) {
    if (!e.regra) throw e;
    return erro(e.message);
  }
  audit(req, 'janela_bloqueada', 'janela', j.id, { motivo, agendamento_cancelado: cancelou ? cancelou.protocolo : null });
  if (cancelou) {
    audit(req, 'agendamento_cancelado', 'agendamento', cancelou.ag_id, { protocolo: cancelou.protocolo, origem: 'bloqueio', motivo });
    notificacoes.bloqueioAfetou(cancelou.ag_id, motivo);
  }
  req.flash('sucesso', cancelou ? `Janela bloqueada e agendamento ${cancelou.protocolo} cancelado. Comprador e fornecedor foram notificados.` : 'Janela bloqueada. Ela deixou de aparecer para os compradores.');
  res.redirect(`/rh/janelas/${j.id}`);
});

r.post('/janelas/:id/desbloquear', (req, res) => {
  const j = janelaDetalhe(id(req), req);
  if (!j) return naoEncontrado(res);
  if (j.status !== 'bloqueado') { req.flash('erro', 'A janela não está bloqueada.'); return res.redirect(`/rh/janelas/${j.id}`); }
  if (j.data < U.isoDate()) { req.flash('erro', 'Não é possível reativar uma janela de data passada.'); return res.redirect(`/rh/janelas/${j.id}`); }
  if (agenda.conflitos(j.data, j.hora_inicio, j.hora_fim, j.id).some((o) => o.status === 'disponivel')) {
    req.flash('erro', 'Existe outra janela disponível no mesmo horário. Resolva o conflito antes de desbloquear.');
    return res.redirect(`/rh/janelas/${j.id}`);
  }
  run("UPDATE janelas SET status = 'disponivel', motivo_bloqueio = NULL, bloqueado_por = NULL, bloqueado_em = NULL WHERE id = ?", j.id);
  audit(req, 'janela_desbloqueada', 'janela', j.id, { motivo_anterior: j.motivo_bloqueio });
  req.flash('sucesso', 'Janela desbloqueada e disponível novamente.');
  res.redirect(`/rh/janelas/${j.id}`);
});

r.post('/janelas/:id/excluir', (req, res) => {
  const j = janelaDetalhe(id(req), req);
  if (!j) return naoEncontrado(res);
  if (get('SELECT 1 FROM agendamentos WHERE janela_id = ?', j.id)) {
    req.flash('erro', 'Esta janela possui histórico de agendamentos e não pode ser excluída. Use o bloqueio.');
    return res.redirect(`/rh/janelas/${j.id}`);
  }
  run('DELETE FROM janelas WHERE id = ?', j.id);
  audit(req, 'janela_excluida', 'janela', j.id, { data: j.data, horario: `${j.hora_inicio}-${j.hora_fim}` });
  req.flash('sucesso', 'Janela excluída.');
  res.redirect('/rh/disponibilidade');
});

r.get('/bloqueios', (req, res) => {
  const hoje = U.isoDate();
  const ff = filtroFilial(req);
  const fsql = ff.escopo ? `AND ${filiais.sqlIn('j.filial_id', ff.escopo)}` : '';
  const bloqueadas = all(
    `SELECT j.*, u.nome AS bloqueado_por_nome, fl.nome AS filial_nome FROM janelas j JOIN filiais fl ON fl.id = j.filial_id
       LEFT JOIN usuarios u ON u.id = j.bloqueado_por
      WHERE j.status = 'bloqueado' ${req.query.todas ? '' : 'AND j.data >= ?'} ${fsql} ORDER BY j.data`, ...(req.query.todas ? [] : [hoje]),
  );
  const proximas = all(
    `SELECT j.*, a.id AS ag_id, a.protocolo, f.razao_social, fl.nome AS filial_nome FROM janelas j
       JOIN filiais fl ON fl.id = j.filial_id
       LEFT JOIN agendamentos a ON a.janela_id = j.id AND a.status IN ${agenda.ATIVOS_SQL}
       LEFT JOIN fornecedores f ON f.id = a.fornecedor_id
      WHERE j.status = 'disponivel' AND j.data >= ? ${fsql} ORDER BY j.data, j.hora_inicio LIMIT 60`, hoje,
  );
  res.render('rh/bloqueios', { titulo: 'Bloqueio de janelas', bloqueadas, proximas, todas: !!req.query.todas, ff });
});

// ======================= Agendamentos =======================
const STATUS_FILTRO = Object.keys(U.STATUS_AGENDAMENTO);
function filtrosDaQuery(q) {
  return {
    de: /^\d{4}-\d{2}-\d{2}$/.test(q.de || '') ? q.de : '',
    ate: /^\d{4}-\d{2}-\d{2}$/.test(q.ate || '') ? q.ate : '',
    fornecedor: String(q.fornecedor || '').trim(),
    comprador: String(q.comprador || '').trim(),
    marca: String(q.marca || '').trim(),
    categoria: String(q.categoria || '').trim(),
    status: STATUS_FILTRO.includes(q.status) ? q.status : '',
    protocolo: String(q.protocolo || '').trim(),
    minParticipantes: parseInt(q.minParticipantes, 10) || '',
    filial: parseInt(q.filial, 10) || '',
  };
}
const semVazios = (f) => Object.fromEntries(Object.entries(f).filter(([, v]) => v !== '' && v != null));

r.get('/agendamentos', (req, res) => {
  const f = filtrosDaQuery(req.query);
  const ff = filtroFilial(req, f.filial);
  const lista = ags.listar({ ...semVazios(f), pendenteAnalise: req.query.analise === '1', filialIds: ff.escopo });
  res.render('rh/agendamentos', { titulo: 'Agendamentos', lista, f, ff, categorias: config.categorias(), analise: req.query.analise === '1' });
});

function agendamentoRh(req, res) {
  const ag = ags.buscar(id(req));
  if (!ag) { naoEncontrado(res, 'Agendamento não encontrado.'); return null; }
  if (!filiais.podeAcessar(req.user, ag.filial_id)) { semAcesso(res); return null; }
  return ag;
}

r.get('/agendamentos/:id', (req, res) => {
  const ag = agendamentoRh(req, res);
  if (!ag) return;
  const historico = all(
    `SELECT au.*, u.nome AS usuario_nome FROM auditoria au LEFT JOIN usuarios u ON u.id = au.usuario_id
      WHERE au.entidade = 'agendamento' AND au.entidade_id = ? ORDER BY au.em DESC`, ag.id,
  );
  res.render('agendamento', {
    titulo: `Agendamento ${ag.protocolo}`, ag, turmas: U.turmasDaJanela(ag), versoes: comprovante.versoes(ag.id),
    base: `/rh/agendamentos/${ag.id}`, voltar: '/rh/agendamentos', historico, ACOES,
    podeCancelar: U.STATUS_ATIVOS.includes(ag.status) && req.user.permissoes.has('rh.agendamentos.gerenciar'),
    podeReagendar: U.STATUS_ATIVOS.includes(ag.status) && req.user.permissoes.has('rh.agendamentos.gerenciar'),
    podeRealizacao: ['agendado', 'confirmado', 'realizado', 'nao_compareceu'].includes(ag.status) && ag.data <= U.isoDate() && req.user.permissoes.has('rh.realizacao'),
    penalidade: penalidades.ativaPorCnpj(ag.cnpj),
    penalidadesDoAgendamento: all('SELECT * FROM penalidades WHERE agendamento_id = ?', ag.id),
    relacionados: {
      de: ag.reagendado_de ? get('SELECT id, protocolo FROM agendamentos WHERE id = ?', ag.reagendado_de) : null,
      para: ag.reagendado_para ? get('SELECT id, protocolo FROM agendamentos WHERE id = ?', ag.reagendado_para) : null,
    },
    mesesPenalidade: config.getInt('penalidade_meses'),
  });
});

r.get('/agendamentos/:id/comprovante.pdf', (req, res, next) => {
  const ag = agendamentoRh(req, res);
  if (ag) enviarPdf(req, res, ag).catch(next);
});

r.post('/agendamentos/:id/confirmar', (req, res) => {
  try {
    const ag = ags.confirmar({ agendamentoId: id(req), usuario: req.user });
    audit(req, 'agendamento_status', 'agendamento', ag.id, { de: ag.status, para: 'confirmado' });
    notificacoes.alterado(ag.id, 'treinamento confirmado pelo RH');
    req.flash('sucesso', 'Agendamento confirmado.');
  } catch (e) { if (!e.regra) throw e; req.flash('erro', e.message); }
  res.redirect(`/rh/agendamentos/${id(req)}`);
});

r.post('/agendamentos/:id/cancelar', (req, res) => {
  try {
    const ag = ags.cancelarPeloRh({ agendamentoId: id(req), usuario: req.user, justificativa: req.body.justificativa });
    audit(req, 'agendamento_cancelado', 'agendamento', ag.id, { protocolo: ag.protocolo, origem: 'rh', justificativa: req.body.justificativa });
    notificacoes.cancelado(ag.id, req.body.justificativa, true);
    req.flash('sucesso', 'Agendamento cancelado pelo RH. Comprador e fornecedor foram notificados.');
  } catch (e) { if (!e.regra) throw e; req.flash('erro', e.message); }
  res.redirect(`/rh/agendamentos/${id(req)}`);
});

r.post('/agendamentos/:id/reemitir', (req, res) => {
  const ag = agendamentoRh(req, res);
  if (!ag) return;
  const c = reemitir(req, ag.id, String(req.body.motivo || '').trim() || 'Reemissão solicitada pelo RH');
  req.flash('sucesso', `Comprovante reemitido (versão ${c.versao}).`);
  res.redirect(`/rh/agendamentos/${ag.id}`);
});

r.post('/agendamentos/:id/enviar-comprovante', (req, res) => {
  const ag = agendamentoRh(req, res);
  if (!ag) return;
  notificacoes.alterado(ag.id, 'reenvio do comprovante pelo RH');
  req.flash('sucesso', 'Comprovante enviado por e-mail ao comprador e ao fornecedor.');
  res.redirect(`/rh/agendamentos/${ag.id}`);
});

r.get('/agendamentos/:id/reagendar', (req, res) => {
  const ag = agendamentoRh(req, res);
  if (!ag) return;
  const { ano, mes, dia } = mesDaQuery(req.query);
  const ffR = filtroFilial(req);
  const cal = agenda.calendarioMes(ano, mes, { perfil: 'comprador', usuarioId: ag.comprador_id, filialIds: ffR.ids, ignorarAgId: ag.id });
  cal.multi = ffR.ids.length > 1;
  res.render('comprador/agendar-data', {
    titulo: `Reagendar ${ag.protocolo}`, cal, dia, janelasDia: dia ? agenda.janelasDisponiveisNoDia(dia, ffR.ids, ag.id) : [],
    fornecedor: fornecedores.obter(ag.fornecedor_id), reagendando: ag,
    acao: `/rh/agendamentos/${ag.id}/reagendar`, base: `/rh/agendamentos/${ag.id}/reagendar`,
  });
});

r.post('/agendamentos/:id/reagendar', (req, res) => {
  const ag = agendamentoRh(req, res);
  if (!ag) return;
  try {
    const nova = agenda.janelaComAgendamento(parseInt(req.body.janela_id, 10));
    if (nova && !filiais.podeAcessar(req.user, nova.filial_id)) throw new ags.RegraError('Você não tem acesso à filial desta janela.');
    const { novoId } = ags.reagendar({ agendamentoId: ag.id, usuario: req.user, novaJanelaId: parseInt(req.body.janela_id, 10) });
    const novo = ags.buscar(novoId);
    audit(req, 'agendamento_reagendado', 'agendamento', ag.id, { de: ag.protocolo, para: novo.protocolo, nova_data: novo.data, por: 'rh' });
    notificacoes.reagendado(novoId);
    req.flash('sucesso', `Reagendado para ${U.dataBr(novo.data)} (protocolo ${novo.protocolo}).`);
    res.redirect(`/rh/agendamentos/${novoId}`);
  } catch (e) {
    if (!e.regra) throw e;
    req.flash('erro', e.message);
    res.redirect(`/rh/agendamentos/${ag.id}/reagendar`);
  }
});

r.post('/agendamentos/:id/realizacao', (req, res) => {
  try {
    const ag = ags.registrarRealizacao({
      agendamentoId: id(req), usuario: req.user, status: req.body.status,
      participantes: req.body.participantes, treinador: req.body.treinador, observacoes: req.body.observacoes,
    });
    audit(req, 'realizacao_registrada', 'agendamento', ag.id, { status: req.body.status, participantes: req.body.participantes });
    req.flash('sucesso', 'Realização registrada.');
  } catch (e) { if (!e.regra) throw e; req.flash('erro', e.message); }
  res.redirect(`/rh/agendamentos/${id(req)}`);
});

/** Análise de cancelamento fora do prazo: aplicar penalidade ou dispensar. */
r.post('/agendamentos/:id/analise', (req, res) => {
  const ag = agendamentoRh(req, res);
  if (!ag) return;
  if (ag.cancelamento_situacao !== 'fora_do_prazo') { req.flash('erro', 'Não há análise pendente para este agendamento.'); return res.redirect(`/rh/agendamentos/${ag.id}`); }
  if (req.body.decisao === 'penalizar') {
    const p = penalidades.aplicar({ fornecedor: { id: ag.fornecedor_id, cnpj: ag.cnpj }, agendamentoId: ag.id, motivo: 'Cancelamento fora do prazo (decisão do RH)', automatica: false, usuarioId: req.user.id });
    run("UPDATE agendamentos SET cancelamento_situacao = 'fora_do_prazo_penalizado' WHERE id = ?", ag.id);
    audit(req, 'penalidade_aplicada', 'penalidade', p.id, { cnpj: ag.cnpj, fim: p.fim, agendamento: ag.protocolo });
    audit(req, 'agendamento_status', 'agendamento', ag.id, { analise: 'penalizado' });
    req.flash('sucesso', `Penalidade aplicada até ${U.dataBr(p.fim)}.`);
  } else {
    run("UPDATE agendamentos SET cancelamento_situacao = 'fora_do_prazo_dispensado' WHERE id = ?", ag.id);
    audit(req, 'agendamento_status', 'agendamento', ag.id, { analise: 'dispensado', justificativa: req.body.justificativa || null });
    req.flash('sucesso', 'Cancelamento analisado: penalidade dispensada.');
  }
  res.redirect(`/rh/agendamentos/${ag.id}`);
});

// ======================= Controle de realização =======================
r.get('/realizacao', (req, res) => {
  const hoje = U.isoDate();
  const ff = filtroFilial(req);
  const pendentes = ags.listar({ status: ['agendado', 'confirmado'], ate: hoje, ordem: 'asc', filialIds: ff.escopo });
  const registrados = ags.listar({ status: ['realizado', 'nao_compareceu'], filialIds: ff.escopo }).slice(0, 30);
  res.render('rh/realizacao', { titulo: 'Controle de realização', pendentes, registrados, ff });
});

// ======================= Fornecedores =======================
r.get('/fornecedores', (req, res) => {
  const q = String(req.query.q || '');
  const lista = fornecedores.buscar(q).map((f) => ({
    ...f, penalidade: penalidades.ativaPorCnpj(f.cnpj),
    total: get("SELECT COUNT(*) AS n FROM agendamentos WHERE fornecedor_id = ? AND status <> 'reagendado'", f.id).n,
  }));
  res.render('fornecedores/lista', { titulo: 'Fornecedores', q, lista, base: '/rh/fornecedores' });
});

r.get('/fornecedores/:id', (req, res) => {
  const f = fornecedores.obter(id(req));
  if (!f) return naoEncontrado(res);
  res.render('fornecedores/detalhe', {
    titulo: f.razao_social, f, base: '/rh/fornecedores', historico: fornecedores.historico(f.id),
    agendamentos: ags.listar({ fornecedorId: f.id }), penalidade: penalidades.ativaPorCnpj(f.cnpj),
    penalidadesLista: all('SELECT * FROM penalidades WHERE fornecedor_id = ? ORDER BY criado_em DESC', f.id),
    mesesPenalidade: config.getInt('penalidade_meses'),
  });
});

r.get('/fornecedores/:id/editar', (req, res) => {
  const f = fornecedores.obter(id(req));
  if (!f) return naoEncontrado(res);
  res.render('fornecedores/form', { titulo: 'Editar fornecedor', d: f, erros: [], acao: `/rh/fornecedores/${f.id}/editar`, voltar: `/rh/fornecedores/${f.id}`, origem: '', duplicado: null });
});

r.post('/fornecedores/:id/editar', (req, res) => {
  const f = fornecedores.obter(id(req));
  if (!f) return naoEncontrado(res);
  const d = fornecedores.normalizar(req.body);
  const { erros } = fornecedores.validar(d, f.id);
  if (erros.length) return res.status(400).render('fornecedores/form', { titulo: 'Editar fornecedor', d: { ...d, id: f.id }, erros, acao: `/rh/fornecedores/${f.id}/editar`, voltar: `/rh/fornecedores/${f.id}`, origem: '', duplicado: null });
  const mudou = fornecedores.atualizar(f.id, d, req.user.id);
  if (mudou.length) audit(req, 'fornecedor_editado', 'fornecedor', f.id, { campos: mudou });
  req.flash('sucesso', mudou.length ? 'Fornecedor atualizado.' : 'Nenhuma alteração.');
  res.redirect(`/rh/fornecedores/${f.id}`);
});

r.post('/fornecedores/:id/penalidade', (req, res) => {
  const f = fornecedores.obter(id(req));
  if (!f) return naoEncontrado(res);
  const motivo = String(req.body.motivo || '').trim();
  const meses = parseInt(req.body.meses, 10);
  if (!motivo || !(meses >= 1 && meses <= 24)) { req.flash('erro', 'Informe o motivo e um período entre 1 e 24 meses.'); return res.redirect(`/rh/fornecedores/${f.id}`); }
  const p = penalidades.aplicar({ fornecedor: f, motivo, meses, automatica: false, usuarioId: req.user.id });
  audit(req, 'penalidade_aplicada', 'penalidade', p.id, { cnpj: f.cnpj, fim: p.fim, manual: true, motivo });
  req.flash('sucesso', `Penalidade aplicada até ${U.dataBr(p.fim)}.`);
  res.redirect(`/rh/fornecedores/${f.id}`);
});

// ======================= Penalidades =======================
r.get('/penalidades', (req, res) => {
  const situacao = ['ativa', 'encerrada', 'removida'].includes(req.query.situacao) ? req.query.situacao : '';
  const q = String(req.query.q || '');
  const lista = penalidades.listar({ situacao, q }).map((p) => ({ ...p, vigente: p.status === 'ativa' && p.fim > U.isoDate() }));
  res.render('rh/penalidades', { titulo: 'Penalidades', lista, situacao, q });
});

r.post('/penalidades/:id/remover', (req, res) => {
  const p = get('SELECT * FROM penalidades WHERE id = ?', id(req));
  if (!p) return naoEncontrado(res);
  const just = String(req.body.justificativa || '').trim();
  if (!just) { req.flash('erro', 'Informe a justificativa para remover a penalidade.'); return res.redirect('/rh/penalidades'); }
  if (p.status !== 'ativa') { req.flash('erro', 'A penalidade não está ativa.'); return res.redirect('/rh/penalidades'); }
  run("UPDATE penalidades SET status = 'removida', encerrada_em = datetime('now','localtime'), encerrada_por = ?, justificativa_remocao = ? WHERE id = ?", req.user.id, just, p.id);
  audit(req, 'penalidade_removida', 'penalidade', p.id, { cnpj: p.cnpj, justificativa: just });
  req.flash('sucesso', 'Penalidade removida. O fornecedor já pode receber novos agendamentos.');
  res.redirect(req.body.voltar && String(req.body.voltar).startsWith('/rh/') ? req.body.voltar : '/rh/penalidades');
});

// ======================= Solicitações de acesso =======================
r.get('/solicitacoes', (req, res) => {
  const status = ['pendente', 'aprovado', 'recusado', 'bloqueado'].includes(req.query.status) ? req.query.status : 'pendente';
  const lista = all("SELECT * FROM usuarios WHERE status = ? AND perfil = 'comprador' ORDER BY criado_em DESC", status);
  res.render('rh/solicitacoes', { titulo: 'Solicitações de acesso', lista, status });
});

function gerarSenhaTemporaria() {
  if (config.getParam('senha_temp_modo') === 'individual') {
    const alfabeto = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
    let s = '';
    while (!U.senhaForte(s)) s = Array.from(crypto.randomBytes(10), (b) => alfabeto[b % alfabeto.length]).join('');
    return { senha: s, individual: true };
  }
  return { senha: config.getParam('senha_temp_padrao'), individual: false };
}

function emailAcessoLiberado(u, temp) {
  email.enviarAsync({
    para: u.email, assunto: 'Acesso liberado – Training Hub', titulo: 'Seu acesso foi aprovado',
    html: `<p>Olá, ${esc(u.nome)}.</p><p>Seu cadastro foi aprovado pelo RH. Para o primeiro acesso:</p>
      <ol><li>Acesse <a href="${email.BASE_URL()}/login">${email.BASE_URL()}/login</a></li>
      <li>Informe seu e-mail e a senha temporária ${temp.individual ? `<strong style="font-family:monospace">${esc(temp.senha)}</strong>` : 'padrão informada pelo RH'}</li>
      <li>Você será direcionado para criar uma nova senha pessoal.</li></ol>
      <p>A senha temporária só serve para o primeiro acesso.</p>`,
  });
}

r.post('/solicitacoes/:id/aprovar', (req, res) => {
  const u = get('SELECT * FROM usuarios WHERE id = ?', id(req));
  if (!u || !['pendente', 'recusado'].includes(u.status)) { req.flash('erro', 'Solicitação inválida.'); return res.redirect('/rh/solicitacoes'); }
  const temp = gerarSenhaTemporaria();
  run("UPDATE usuarios SET status = 'aprovado', perfil = 'comprador', perfil_id = COALESCE(perfil_id, ?), senha_hash = ?, senha_temporaria = 1, aprovado_em = datetime('now','localtime'), aprovado_por = ?, justificativa = NULL WHERE id = ?",
    permissoes.perfilBase('comprador').id, bcrypt.hashSync(temp.senha, 10), req.user.id, u.id);
  audit(req, 'usuario_aprovado', 'usuario', u.id, { email: u.email });
  emailAcessoLiberado(u, temp);
  req.flash('sucesso', `Acesso de ${u.nome} aprovado. As instruções de primeiro acesso foram enviadas por e-mail.`);
  res.redirect('/rh/solicitacoes');
});

r.post('/solicitacoes/:id/recusar', (req, res) => {
  const u = get('SELECT * FROM usuarios WHERE id = ?', id(req));
  if (!u || u.status !== 'pendente') { req.flash('erro', 'Solicitação inválida.'); return res.redirect('/rh/solicitacoes'); }
  const just = String(req.body.justificativa || '').trim();
  run("UPDATE usuarios SET status = 'recusado', justificativa = ? WHERE id = ?", just || null, u.id);
  audit(req, 'usuario_recusado', 'usuario', u.id, { justificativa: just });
  email.enviarAsync({
    para: u.email, assunto: 'Solicitação de acesso recusada', titulo: 'Solicitação de acesso',
    html: `<p>Olá, ${esc(u.nome)}.</p><p>Sua solicitação de acesso ao Training Hub foi recusada.${just ? ` Motivo: <em>${esc(just)}</em>.` : ''}</p><p>Em caso de dúvidas, procure o RH.</p>`,
  });
  req.flash('sucesso', 'Solicitação recusada.');
  res.redirect('/rh/solicitacoes');
});

// ======================= Usuários =======================
r.get('/usuarios', (req, res) => {
  const f = { q: String(req.query.q || '').trim(), setor: String(req.query.setor || '').trim(), status: req.query.status || '', perfil: parseInt(req.query.perfil, 10) || '' };
  const where = [];
  const p = [];
  if (f.q) { where.push('(u.nome LIKE ? OR u.email LIKE ?)'); p.push(`%${f.q}%`, `%${f.q}%`); }
  if (f.setor) { where.push('u.setor = ?'); p.push(f.setor); }
  if (['pendente', 'aprovado', 'recusado', 'bloqueado'].includes(f.status)) { where.push('u.status = ?'); p.push(f.status); }
  if (f.perfil) { where.push('u.perfil_id = ?'); p.push(f.perfil); }
  const lista = all(
    `SELECT u.*, pf.nome AS perfil_nome, (SELECT COUNT(*) FROM usuario_permissoes x WHERE x.usuario_id = u.id) AS excecoes
       FROM usuarios u LEFT JOIN perfis pf ON pf.id = u.perfil_id ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY u.nome`, ...p,
  );
  const setores = all("SELECT DISTINCT setor FROM usuarios WHERE setor IS NOT NULL AND setor <> '' ORDER BY setor").map((s) => s.setor);
  res.render('rh/usuarios', { titulo: 'Usuários', lista, f, setores, perfis: permissoes.listarPerfis() });
});

/** Perfis que o usuário logado pode atribuir: todos, se ele gerencia permissões; senão só o de comprador. */
const perfisAtribuiveis = (req) => (req.user.permissoes.has('rh.permissoes') ? permissoes.listarPerfis() : [permissoes.perfilBase('comprador')]);

r.get('/usuarios/novo', (req, res) => res.render('rh/usuario-novo', {
  titulo: 'Novo usuário', d: { perfil_id: permissoes.perfilBase('comprador').id }, erros: [], perfis: perfisAtribuiveis(req), filiaisOpc: filiais.doUsuario(req.user), restrito: filiais.marcadas(req.user.id).length > 0,
}));
r.post('/usuarios/novo', (req, res) => {
  const d = Object.fromEntries(['nome', 'email', 'setor', 'cargo', 'matricula', 'telefone'].map((c) => [c, String(req.body[c] || '').trim()]));
  d.email = d.email.toLowerCase();
  d.perfil_id = parseInt(req.body.perfil_id, 10);
  const perfis = perfisAtribuiveis(req);
  const perfil = perfis.find((x) => x.id === d.perfil_id);
  const erros = [];
  if (!d.nome) erros.push('Informe o nome.');
  if (!U.emailValido(d.email)) erros.push('E-mail inválido.');
  else if (get('SELECT 1 FROM usuarios WHERE email = ?', d.email)) erros.push('E-mail já cadastrado.');
  if (!d.setor || !d.cargo) erros.push('Informe setor e cargo.');
  if (!perfil) erros.push('Perfil inválido.');
  const escolha = filiaisDoForm(req);
  if (escolha.erro) erros.push(escolha.erro);
  d.acesso_filiais = req.body.acesso_filiais;
  d.filiais = [].concat(req.body.filiais || []).map(Number);
  if (erros.length) return res.status(400).render('rh/usuario-novo', { titulo: 'Novo usuário', d, erros, perfis, filiaisOpc: filiais.doUsuario(req.user), restrito: filiais.marcadas(req.user.id).length > 0 });
  const temp = gerarSenhaTemporaria();
  const ins = run(
    `INSERT INTO usuarios (nome, email, setor, cargo, matricula, telefone, perfil, perfil_id, status, senha_hash, senha_temporaria, aprovado_em, aprovado_por)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'aprovado', ?, 1, datetime('now','localtime'), ?)`,
    d.nome, d.email, d.setor, d.cargo, d.matricula || null, d.telefone || null, perfil.area, perfil.id, bcrypt.hashSync(temp.senha, 10), req.user.id,
  );
  const uid = Number(ins.lastInsertRowid);
  if (escolha.ids.length) filiais.definirDoUsuario(uid, escolha.ids);
  audit(req, 'usuario_criado', 'usuario', uid, { email: d.email, perfil: perfil.nome });
  emailAcessoLiberado(d, temp);
  req.flash('sucesso', `Usuário criado. As instruções de primeiro acesso foram enviadas por e-mail.${temp.individual ? ` Senha temporária: ${temp.senha}` : ''}`);
  res.redirect(`/rh/usuarios/${uid}`);
});

r.get('/usuarios/:id', (req, res) => {
  const u = get('SELECT u.*, a.nome AS aprovado_por_nome FROM usuarios u LEFT JOIN usuarios a ON a.id = u.aprovado_por WHERE u.id = ?', id(req));
  if (!u) return naoEncontrado(res);
  const lista = u.perfil === 'comprador' ? ags.listar({ compradorId: u.id }) : [];
  const historico = all(
    `SELECT au.*, x.nome AS usuario_nome FROM auditoria au LEFT JOIN usuarios x ON x.id = au.usuario_id
      WHERE (au.entidade = 'usuario' AND au.entidade_id = ?) ORDER BY au.em DESC LIMIT 50`, u.id,
  );
  const perfil = permissoes.perfilDoUsuario(u);
  const doPerfil = permissoes.permissoesDoPerfil(perfil);
  const excecoes = Object.fromEntries(permissoes.excecoesDoUsuario(u.id).map((e) => [e.permissao, e.concedida ? 'conceder' : 'retirar']));
  res.render('rh/usuario', {
    titulo: u.nome, u, lista, historico, ACOES, perfil, perfis: permissoes.listarPerfis(),
    grupos: permissoes.CATALOGO.filter((g) => g.area === perfil.area), doPerfil, excecoes, efetivas: permissoes.efetivas(u),
    filiaisMarcadas: filiais.marcadas(u.id), filiaisOpc: filiais.doUsuario(req.user), restrito: filiais.marcadas(req.user.id).length > 0,
  });
});

/** Lê a escolha de filiais do formulário: [] = todas. Quem tem acesso restrito só pode marcar as próprias filiais. */
function filiaisDoForm(req) {
  const opc = filiais.doUsuario(req.user).map((f) => f.id);
  const restrito = filiais.marcadas(req.user.id).length > 0;
  if (req.body.acesso_filiais !== 'especificas') return restrito ? { erro: 'Seu acesso é restrito a algumas filiais. Marque as filiais deste usuário.' } : { ids: [] };
  const ids = [...new Set([].concat(req.body.filiais || []).map(Number))].filter((x) => opc.includes(x));
  if (!ids.length) return { erro: 'Marque ao menos uma filial.' };
  return { ids };
}

r.post('/usuarios/:id/filiais', (req, res) => {
  const u = get('SELECT * FROM usuarios WHERE id = ?', id(req));
  if (!u) return naoEncontrado(res);
  if (u.id === req.user.id) { req.flash('erro', 'Você não pode alterar as próprias filiais de acesso.'); return res.redirect(`/rh/usuarios/${u.id}`); }
  const r2 = filiaisDoForm(req);
  if (r2.erro) { req.flash('erro', r2.erro); return res.redirect(`/rh/usuarios/${u.id}#filiais`); }
  const antes = filiais.marcadas(u.id);
  filiais.definirDoUsuario(u.id, r2.ids);
  const nomes = (ids) => (ids.length ? ids.map((x) => (filiais.obter(x) || {}).nome).join(', ') : 'Todas');
  audit(req, 'usuario_filiais', 'usuario', u.id, { de: nomes(antes), para: nomes(r2.ids) });
  req.flash('sucesso', 'Filiais de acesso atualizadas.');
  res.redirect(`/rh/usuarios/${u.id}#filiais`);
});

r.post('/usuarios/:id/status', (req, res) => {
  const u = get('SELECT * FROM usuarios WHERE id = ?', id(req));
  if (!u) return naoEncontrado(res);
  if (u.id === req.user.id) { req.flash('erro', 'Você não pode alterar o próprio status.'); return res.redirect(`/rh/usuarios/${u.id}`); }
  const acao = req.body.acao;
  try {
    if (acao === 'bloquear' && u.status === 'aprovado') {
      permissoes.protegido(() => run("UPDATE usuarios SET status = 'bloqueado', justificativa = ? WHERE id = ?", String(req.body.justificativa || '').trim() || null, u.id));
      encerrarSessoes(u.id);
      audit(req, 'usuario_bloqueado', 'usuario', u.id, { justificativa: req.body.justificativa });
      email.enviarAsync({ para: u.email, assunto: 'Conta bloqueada – Training Hub', titulo: 'Conta bloqueada', html: `<p>Olá, ${esc(u.nome)}.</p><p>Seu acesso ao Training Hub foi bloqueado pelo RH. Em caso de dúvidas, procure o RH.</p>` });
      req.flash('sucesso', 'Usuário bloqueado.');
    } else if (acao === 'reativar' && u.status === 'bloqueado') {
      run("UPDATE usuarios SET status = 'aprovado', justificativa = NULL WHERE id = ?", u.id);
      audit(req, 'usuario_reativado', 'usuario', u.id);
      email.enviarAsync({ para: u.email, assunto: 'Conta reativada – Training Hub', titulo: 'Conta reativada', html: `<p>Olá, ${esc(u.nome)}.</p><p>Seu acesso ao Training Hub foi reativado.</p>` });
      req.flash('sucesso', 'Usuário reativado.');
    } else {
      req.flash('erro', 'Ação inválida para a situação atual do usuário.');
    }
  } catch (e) {
    if (!(e instanceof permissoes.PermissaoError)) throw e;
    req.flash('erro', e.message);
  }
  res.redirect(`/rh/usuarios/${u.id}`);
});

// Redefinição de senha pelo RH: útil quando o e-mail não chega (ex.: SMTP ainda não configurado)
r.post('/usuarios/:id/redefinir-senha', (req, res) => {
  const u = get('SELECT * FROM usuarios WHERE id = ?', id(req));
  if (!u) return naoEncontrado(res);
  if (u.id === req.user.id) { req.flash('erro', 'Para trocar a sua própria senha, use "Alterar senha" no menu do seu usuário.'); return res.redirect(`/rh/usuarios/${u.id}`); }
  if (u.status !== 'aprovado') { req.flash('erro', 'Só é possível redefinir a senha de usuários ativos.'); return res.redirect(`/rh/usuarios/${u.id}`); }
  const temp = gerarSenhaTemporaria();
  run('UPDATE usuarios SET senha_hash = ?, senha_temporaria = 1 WHERE id = ?', bcrypt.hashSync(temp.senha, 10), u.id);
  run("UPDATE tokens SET usado_em = datetime('now','localtime') WHERE usuario_id = ? AND tipo = 'reset' AND usado_em IS NULL", u.id);
  encerrarSessoes(u.id);
  audit(req, 'senha_redefinida_rh', 'usuario', u.id);
  email.enviarAsync({
    para: u.email, assunto: 'Senha redefinida – Training Hub', titulo: 'Sua senha foi redefinida',
    html: `<p>Olá, ${esc(u.nome)}.</p><p>O RH redefiniu sua senha de acesso ao Training Hub.</p>
      <ol><li>Acesse <a href="${email.BASE_URL()}/login">${email.BASE_URL()}/login</a></li>
      <li>Informe seu e-mail e a senha temporária ${temp.individual ? `<strong style="font-family:monospace">${esc(temp.senha)}</strong>` : 'padrão informada pelo RH'}</li>
      <li>Você será direcionado para criar uma nova senha pessoal.</li></ol>`,
  });
  req.flash('sucesso', temp.individual
    ? `Senha redefinida. Senha temporária: ${temp.senha} (informe ao usuário; ela também foi enviada por e-mail). A troca é obrigatória no próximo acesso.`
    : 'Senha redefinida para a senha temporária padrão. Informe ao usuário; a troca é obrigatória no próximo acesso.');
  res.redirect(`/rh/usuarios/${u.id}`);
});

r.post('/usuarios/:id/perfil', (req, res) => {
  const u = get('SELECT * FROM usuarios WHERE id = ?', id(req));
  if (!u) return naoEncontrado(res);
  if (u.id === req.user.id) { req.flash('erro', 'Você não pode alterar o próprio perfil.'); return res.redirect(`/rh/usuarios/${u.id}`); }
  const novo = permissoes.perfilPorId(parseInt(req.body.perfil_id, 10));
  if (!novo || u.status !== 'aprovado') { req.flash('erro', 'Perfil inválido ou usuário inativo.'); return res.redirect(`/rh/usuarios/${u.id}`); }
  const atual = permissoes.perfilDoUsuario(u);
  try {
    permissoes.protegido(() => {
      run('UPDATE usuarios SET perfil = ?, perfil_id = ? WHERE id = ?', novo.area, novo.id, u.id);
      // Exceções individuais só valem dentro da mesma área
      if (novo.area !== atual.area) run('DELETE FROM usuario_permissoes WHERE usuario_id = ?', u.id);
    });
    audit(req, 'usuario_perfil', 'usuario', u.id, { de: atual.nome, para: novo.nome });
    if (novo.area !== atual.area) encerrarSessoes(u.id);
    req.flash('sucesso', `Perfil alterado para "${novo.nome}".`);
  } catch (e) {
    if (!(e instanceof permissoes.PermissaoError)) throw e;
    req.flash('erro', e.message);
  }
  res.redirect(`/rh/usuarios/${u.id}`);
});

r.post('/usuarios/:id/permissoes', (req, res) => {
  const u = get('SELECT * FROM usuarios WHERE id = ?', id(req));
  if (!u) return naoEncontrado(res);
  if (u.id === req.user.id) { req.flash('erro', 'Você não pode alterar as próprias permissões. Peça a outro administrador.'); return res.redirect(`/rh/usuarios/${u.id}`); }
  const perfil = permissoes.perfilDoUsuario(u);
  const doPerfil = permissoes.permissoesDoPerfil(perfil);
  const escolha = req.body.p || {};
  const mudancas = [];
  try {
    permissoes.protegido(() => {
      for (const k of permissoes.chavesDaArea(perfil.area)) {
        const v = escolha[k];
        const antes = get('SELECT concedida FROM usuario_permissoes WHERE usuario_id = ? AND permissao = ?', u.id, k);
        // Uma exceção igual ao que o perfil já define não é guardada
        const conceder = v === 'conceder' && !doPerfil.has(k);
        const retirar = v === 'retirar' && doPerfil.has(k);
        if (conceder || retirar) {
          const val = conceder ? 1 : 0;
          if (!antes || antes.concedida !== val) {
            run('INSERT INTO usuario_permissoes (usuario_id, permissao, concedida) VALUES (?, ?, ?) ON CONFLICT (usuario_id, permissao) DO UPDATE SET concedida = excluded.concedida', u.id, k, val);
            mudancas.push(`${conceder ? '+' : '−'} ${permissoes.ROTULOS[k]}`);
          }
        } else if (antes) {
          run('DELETE FROM usuario_permissoes WHERE usuario_id = ? AND permissao = ?', u.id, k);
          mudancas.push(`padrão do perfil: ${permissoes.ROTULOS[k]}`);
        }
      }
    });
  } catch (e) {
    if (!(e instanceof permissoes.PermissaoError)) throw e;
    req.flash('erro', e.message);
    return res.redirect(`/rh/usuarios/${u.id}#permissoes`);
  }
  if (mudancas.length) audit(req, 'permissoes_usuario', 'usuario', u.id, { alteracoes: mudancas });
  req.flash('sucesso', mudancas.length ? 'Permissões do usuário atualizadas.' : 'Nenhuma alteração.');
  res.redirect(`/rh/usuarios/${u.id}#permissoes`);
});

// ======================= Perfis e permissões =======================
r.get('/perfis', (req, res) => {
  res.render('rh/perfis', { titulo: 'Perfis e permissões', perfis: permissoes.listarPerfis(), CATALOGO: permissoes.CATALOGO, AREAS: permissoes.AREAS, d: {}, erros: [] });
});

r.post('/perfis/salvar', (req, res) => {
  const marcadas = req.body.p || {};
  const mudancas = [];
  try {
    permissoes.protegido(() => {
      for (const perfil of permissoes.listarPerfis()) {
        if (perfil.sistema === 'admin') continue;
        const enviadas = [].concat(marcadas[`id${perfil.id}`] || []).map(String);
        const novas = new Set(permissoes.chavesDaArea(perfil.area).filter((k) => enviadas.includes(k)));
        const add = [...novas].filter((k) => !perfil.permissoes.has(k));
        const rem = [...perfil.permissoes].filter((k) => !novas.has(k));
        if (!add.length && !rem.length) continue;
        run('DELETE FROM perfil_permissoes WHERE perfil_id = ?', perfil.id);
        for (const k of novas) run('INSERT INTO perfil_permissoes (perfil_id, permissao) VALUES (?, ?)', perfil.id, k);
        mudancas.push({ perfil: perfil.nome, concedidas: add.map((k) => permissoes.ROTULOS[k]), retiradas: rem.map((k) => permissoes.ROTULOS[k]) });
      }
    });
  } catch (e) {
    if (!(e instanceof permissoes.PermissaoError)) throw e;
    req.flash('erro', e.message);
    return res.redirect('/rh/perfis');
  }
  for (const m of mudancas) audit(req, 'permissoes_perfil', 'perfil', null, m);
  req.flash('sucesso', mudancas.length ? `Permissões atualizadas: ${mudancas.map((m) => m.perfil).join(', ')}.` : 'Nenhuma alteração.');
  res.redirect('/rh/perfis');
});

function validarPerfil(d, idAtual) {
  const erros = [];
  if (!d.nome || d.nome.length < 3) erros.push('Informe o nome do perfil (mínimo 3 caracteres).');
  else if (get('SELECT 1 FROM perfis WHERE nome = ? AND id <> ?', d.nome, idAtual || 0)) erros.push('Já existe um perfil com esse nome.');
  return erros;
}

r.post('/perfis/novo', (req, res) => {
  const d = { nome: String(req.body.nome || '').trim(), descricao: String(req.body.descricao || '').trim(), area: req.body.area, copiar: parseInt(req.body.copiar, 10) || null };
  const erros = validarPerfil(d);
  if (!permissoes.AREAS[d.area]) erros.push('Escolha a área do perfil.');
  const origem = d.copiar ? permissoes.perfilPorId(d.copiar) : null;
  if (origem && origem.area !== d.area) erros.push('Só é possível copiar permissões de um perfil da mesma área.');
  if (erros.length) {
    return res.status(400).render('rh/perfis', { titulo: 'Perfis e permissões', perfis: permissoes.listarPerfis(), CATALOGO: permissoes.CATALOGO, AREAS: permissoes.AREAS, d, erros });
  }
  const pid = tx(() => {
    const novo = Number(run('INSERT INTO perfis (nome, descricao, area) VALUES (?, ?, ?)', d.nome, d.descricao || null, d.area).lastInsertRowid);
    if (origem) for (const k of permissoes.permissoesDoPerfil(origem)) run('INSERT INTO perfil_permissoes (perfil_id, permissao) VALUES (?, ?)', novo, k);
    return novo;
  });
  audit(req, 'perfil_criado', 'perfil', pid, { nome: d.nome, area: d.area, copiado_de: origem ? origem.nome : null });
  req.flash('sucesso', `Perfil "${d.nome}" criado. Marque as permissões dele na tabela e clique em "Salvar permissões".`);
  res.redirect(`/rh/perfis#perfil-${pid}`);
});

r.post('/perfis/:id/editar', (req, res) => {
  const p = permissoes.perfilPorId(id(req));
  if (!p) return naoEncontrado(res);
  const d = { nome: String(req.body.nome || '').trim(), descricao: String(req.body.descricao || '').trim() };
  const erros = validarPerfil(d, p.id);
  if (erros.length) { req.flash('erro', erros.join(' ')); return res.redirect('/rh/perfis'); }
  run('UPDATE perfis SET nome = ?, descricao = ? WHERE id = ?', d.nome, d.descricao || null, p.id);
  audit(req, 'perfil_editado', 'perfil', p.id, { de: p.nome, para: d.nome });
  req.flash('sucesso', 'Perfil atualizado.');
  res.redirect('/rh/perfis');
});

r.post('/perfis/:id/excluir', (req, res) => {
  const p = permissoes.perfilPorId(id(req));
  if (!p) return naoEncontrado(res);
  if (p.sistema) { req.flash('erro', 'Perfis do sistema não podem ser excluídos.'); return res.redirect('/rh/perfis'); }
  const n = get('SELECT COUNT(*) AS n FROM usuarios WHERE perfil_id = ?', p.id).n;
  if (n) { req.flash('erro', `O perfil "${p.nome}" tem ${n} usuário(s). Mude o perfil deles antes de excluir.`); return res.redirect('/rh/perfis'); }
  run('DELETE FROM perfis WHERE id = ?', p.id);
  audit(req, 'perfil_excluido', 'perfil', p.id, { nome: p.nome });
  req.flash('sucesso', `Perfil "${p.nome}" excluído.`);
  res.redirect('/rh/perfis');
});

// ======================= Relatórios =======================
r.get('/relatorios', (req, res) => {
  const hoje = new Date();
  const f = filtrosDaQuery(req.query);
  if (!f.de) f.de = U.isoDate(new Date(hoje.getFullYear(), hoje.getMonth() - 2, 1));
  if (!f.ate) f.ate = U.isoDate(new Date(hoje.getFullYear(), hoje.getMonth() + 1, 0));
  const ff = filtroFilial(req, f.filial);
  const lista = ags.listar({ ...semVazios(f), filialIds: ff.escopo });
  res.render('rh/relatorios', { titulo: 'Relatórios', f, ff, lista, ind: indicadores.gerenciais(lista, f.de, f.ate, ff.escopo), categorias: config.categorias(), qs: new URLSearchParams(semVazios(f)).toString() });
});

r.get('/relatorios.csv', (req, res) => {
  const f = filtrosDaQuery(req.query);
  const lista = ags.listar({ ...semVazios(f), filialIds: filtroFilial(req, f.filial).escopo });
  const cab = ['Protocolo', 'Status', 'Filial', 'Data', 'Dia da semana', 'Horário', 'Turmas', 'Fornecedor', 'Nome fantasia', 'CNPJ', 'Marca', 'Tema', 'Categoria',
    'Comprador', 'Participantes (total)', 'Participantes por turma', 'Treinador', 'Agendado em', 'Cancelado em', 'Motivo cancelamento', 'Situação cancelamento'];
  const cel = (v) => { const s = String(v ?? ''); return /[;"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const linhas = lista.map((a) => [
    a.protocolo, U.STATUS_AGENDAMENTO[a.status], a.filial_nome, U.dataBr(a.data), U.diaSemana(a.data), `${a.hora_inicio}-${a.hora_fim}`, a.qtd_turmas,
    a.razao_social, a.nome_fantasia, U.formatCnpj(a.cnpj), a.marca || a.fornecedor_marca, a.tema, a.categoria, a.comprador_nome,
    a.total_participantes ?? '', a.participantes_lista ? a.participantes_lista.join('/') : '', a.treinador_realizado, U.dataBr(a.criado_em),
    U.dataBr(a.cancelado_em), a.motivo_cancelamento, a.cancelamento_situacao,
  ].map(cel).join(';'));
  audit(req, 'relatorio_exportado', null, null, { filtros: semVazios(f), linhas: lista.length });
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="treinamentos-${U.isoDate()}.csv"` });
  // BOM + separador ";" para abrir corretamente no Excel em português
  res.send('﻿' + [cab.join(';'), ...linhas].join('\r\n'));
});

// ======================= Configurações =======================
const PARAMS_EDITAVEIS = [
  'empresa_nome', 'senha_temp_modo', 'senha_temp_padrao', 'matricula_obrigatoria', 'reset_validade_min', 'cancel_antecedencia_horas', 'penalidade_meses',
  'penalidade_fora_prazo', 'padrao_turno', 'padrao_hora_inicio', 'padrao_duracao', 'padrao_intervalo', 'padrao_qtd_turmas', 'padrao_capacidade',
  'categorias', 'lembretes', 'lembretes_comprador', 'lembretes_fornecedor', 'lembretes_rh', 'rh_email_notificacoes', 'comprovante_contato_comprador',
];
const CHECKBOXES = ['matricula_obrigatoria', 'lembretes_comprador', 'lembretes_fornecedor', 'lembretes_rh', 'comprovante_contato_comprador'];

r.get('/configuracoes', (req, res) => res.render('rh/configuracoes', { titulo: 'Configurações', c: config.getAll(), erros: [], smtp: email.smtpConfigurado() }));

r.post('/configuracoes', (req, res) => {
  const b = req.body;
  const erros = [];
  const novo = {};
  for (const k of PARAMS_EDITAVEIS) novo[k] = CHECKBOXES.includes(k) ? (b[k] === '1' ? '1' : '0') : String(b[k] ?? '').trim();
  const inteiro = (k, min, max, nome) => { const n = parseInt(novo[k], 10); if (!(n >= min && n <= max)) erros.push(`${nome}: valor entre ${min} e ${max}.`); else novo[k] = String(n); };
  inteiro('cancel_antecedencia_horas', 1, 720, 'Antecedência mínima de cancelamento');
  inteiro('penalidade_meses', 1, 24, 'Duração da penalidade');
  inteiro('reset_validade_min', 5, 1440, 'Validade do link de recuperação');
  inteiro('padrao_duracao', 10, 600, 'Duração padrão');
  inteiro('padrao_intervalo', 0, 240, 'Intervalo padrão');
  inteiro('padrao_qtd_turmas', 1, 10, 'Quantidade padrão de turmas');
  inteiro('padrao_capacidade', 1, 500, 'Capacidade padrão');
  if (!/^\d{2}:\d{2}$/.test(novo.padrao_hora_inicio)) erros.push('Horário inicial padrão inválido.');
  if (!['manha', 'tarde', 'noite'].includes(novo.padrao_turno)) erros.push('Turno padrão inválido.');
  if (!['padrao', 'individual'].includes(novo.senha_temp_modo)) erros.push('Modo de senha temporária inválido.');
  if (novo.senha_temp_modo === 'padrao' && novo.senha_temp_padrao.length < 8) erros.push('A senha temporária padrão deve ter ao menos 8 caracteres.');
  if (!['manual', 'automatica'].includes(novo.penalidade_fora_prazo)) erros.push('Regra de cancelamento fora do prazo inválida.');
  if (novo.lembretes && !novo.lembretes.split(',').every((s) => /^\s*\d+[dhDH]\s*$/.test(s))) erros.push('Lembretes: use o formato 7d,3d,48h,24h.');
  if (!novo.categorias.split('\n').some((s) => s.trim())) erros.push('Informe ao menos uma categoria.');
  if (!novo.empresa_nome) erros.push('Informe o nome da empresa.');
  if (erros.length) return res.status(400).render('rh/configuracoes', { titulo: 'Configurações', c: { ...config.getAll(), ...novo }, erros, smtp: email.smtpConfigurado() });
  const atual = config.getAll();
  const alterados = PARAMS_EDITAVEIS.filter((k) => String(atual[k]) !== novo[k]);
  for (const k of alterados) config.setParam(k, novo[k]);
  if (alterados.length) audit(req, 'parametros_alterados', 'parametros', null, { campos: alterados.map((k) => (k === 'senha_temp_padrao' ? `${k} (valor oculto)` : k)) });
  req.flash('sucesso', alterados.length ? 'Configurações salvas.' : 'Nenhuma alteração.');
  res.redirect('/rh/configuracoes');
});

r.get('/configuracoes/informativo', (req, res) => {
  const atual = config.informativoAtual();
  const versoes = all('SELECT v.*, u.nome AS autor, (SELECT COUNT(*) FROM comprovantes c WHERE c.informativo_versao_id = v.id) AS usos FROM informativo_versoes v LEFT JOIN usuarios u ON u.id = v.criado_por ORDER BY v.id DESC');
  const exemplo = { hora_inicio: config.getParam('padrao_hora_inicio'), duracao_min: config.getInt('padrao_duracao'), intervalo_min: config.getInt('padrao_intervalo'), qtd_turmas: config.getInt('padrao_qtd_turmas'), capacidade: config.getInt('padrao_capacidade') };
  res.render('rh/informativo', { titulo: 'Informativo do comprovante', atual, versoes, previa: comprovante.renderInformativo(atual.texto, exemplo) });
});

r.post('/configuracoes/informativo', (req, res) => {
  const texto = String(req.body.texto || '').replace(/\r\n/g, '\n').trim();
  if (texto.length < 20) { req.flash('erro', 'O informativo está muito curto.'); return res.redirect('/rh/configuracoes/informativo'); }
  if (texto === config.informativoAtual().texto) { req.flash('aviso', 'Nenhuma alteração no texto.'); return res.redirect('/rh/configuracoes/informativo'); }
  const ins = run('INSERT INTO informativo_versoes (texto, criado_por) VALUES (?, ?)', texto, req.user.id);
  audit(req, 'informativo_alterado', 'informativo', Number(ins.lastInsertRowid));
  req.flash('sucesso', 'Nova versão do informativo salva. Ela vale para os próximos comprovantes; os já emitidos mantêm a versão original.');
  res.redirect('/rh/configuracoes/informativo');
});

// ---------- Filiais ----------
function dadosFilial(body) {
  return { nome: String(body.nome || '').trim(), cidade: String(body.cidade || '').trim(), endereco: String(body.endereco || '').trim() };
}
function errosFilial(d, idAtual = 0) {
  const erros = [];
  if (d.nome.length < 2) erros.push('Informe o nome da filial.');
  else if (get('SELECT 1 FROM filiais WHERE nome = ? AND id <> ?', d.nome, idAtual)) erros.push('Já existe uma filial com esse nome.');
  return erros;
}
r.get('/configuracoes/filiais', (req, res) => res.render('rh/filiais', { titulo: 'Filiais', lista: filiais.todas(), d: {}, erros: [] }));
r.post('/configuracoes/filiais', (req, res) => {
  const d = dadosFilial(req.body);
  const erros = errosFilial(d);
  if (erros.length) return res.status(400).render('rh/filiais', { titulo: 'Filiais', lista: filiais.todas(), d, erros });
  const fid = Number(run('INSERT INTO filiais (nome, cidade, endereco) VALUES (?, ?, ?)', d.nome, d.cidade || null, d.endereco || null).lastInsertRowid);
  audit(req, 'filial_criada', 'filial', fid, d);
  req.flash('sucesso', `Filial "${d.nome}" cadastrada. Agora você já pode criar janelas para ela em Janelas → Disponibilidade.`);
  res.redirect('/rh/configuracoes/filiais');
});
r.post('/configuracoes/filiais/:id', (req, res) => {
  const f = filiais.obter(id(req));
  if (!f) return naoEncontrado(res);
  const d = dadosFilial(req.body);
  const ativa = req.body.ativa === '1' ? 1 : 0;
  const erros = errosFilial(d, f.id);
  if (!ativa && f.ativa && !get('SELECT 1 FROM filiais WHERE ativa = 1 AND id <> ?', f.id)) erros.push('É preciso manter ao menos uma filial ativa.');
  if (erros.length) { req.flash('erro', erros.join(' ')); return res.redirect('/rh/configuracoes/filiais'); }
  run('UPDATE filiais SET nome = ?, cidade = ?, endereco = ?, ativa = ? WHERE id = ?', d.nome, d.cidade || null, d.endereco || null, ativa, f.id);
  audit(req, 'filial_editada', 'filial', f.id, { antes: { nome: f.nome, cidade: f.cidade, endereco: f.endereco, ativa: f.ativa }, depois: { ...d, ativa } });
  req.flash('sucesso', 'Filial atualizada. Os próximos comprovantes já usam os novos dados.');
  res.redirect('/rh/configuracoes/filiais');
});
r.post('/configuracoes/filiais/:id/excluir', (req, res) => {
  const f = filiais.todas().find((x) => x.id === id(req));
  if (!f) return naoEncontrado(res);
  if (f.janelas || f.usuarios) { req.flash('erro', 'Esta filial tem janelas ou usuários vinculados. Desative-a em vez de excluir.'); return res.redirect('/rh/configuracoes/filiais'); }
  if (!get('SELECT 1 FROM filiais WHERE ativa = 1 AND id <> ?', f.id)) { req.flash('erro', 'É preciso manter ao menos uma filial ativa.'); return res.redirect('/rh/configuracoes/filiais'); }
  run('DELETE FROM filiais WHERE id = ?', f.id);
  audit(req, 'filial_excluida', 'filial', f.id, { nome: f.nome });
  req.flash('sucesso', `Filial "${f.nome}" excluída.`);
  res.redirect('/rh/configuracoes/filiais');
});

r.get('/configuracoes/feriados', (req, res) => {
  res.render('rh/feriados', { titulo: 'Feriados', lista: all('SELECT * FROM feriados WHERE data >= ? ORDER BY data', U.addDays(U.isoDate(), -365)) });
});
r.post('/configuracoes/feriados', (req, res) => {
  const data = String(req.body.data || '');
  const descricao = String(req.body.descricao || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(data) || !descricao) { req.flash('erro', 'Informe data e descrição.'); return res.redirect('/rh/configuracoes/feriados'); }
  if (get('SELECT 1 FROM feriados WHERE data = ?', data)) { req.flash('erro', 'Já existe feriado nesta data.'); return res.redirect('/rh/configuracoes/feriados'); }
  const ins = run('INSERT INTO feriados (data, descricao) VALUES (?, ?)', data, descricao);
  audit(req, 'feriado_criado', 'feriado', Number(ins.lastInsertRowid), { data, descricao });
  const afetadas = get("SELECT COUNT(*) AS n FROM janelas WHERE data = ? AND status = 'disponivel'", data).n;
  req.flash(afetadas ? 'aviso' : 'sucesso', afetadas ? `Feriado cadastrado. Atenção: já existem ${afetadas} janela(s) disponível(is) nesta data — avalie bloqueá-las.` : 'Feriado cadastrado.');
  res.redirect('/rh/configuracoes/feriados');
});
r.post('/configuracoes/feriados/:id/excluir', (req, res) => {
  const f = get('SELECT * FROM feriados WHERE id = ?', id(req));
  if (f) { run('DELETE FROM feriados WHERE id = ?', f.id); audit(req, 'feriado_excluido', 'feriado', f.id, { data: f.data }); }
  req.flash('sucesso', 'Feriado excluído.');
  res.redirect('/rh/configuracoes/feriados');
});

r.get('/configuracoes/emails', (req, res) => {
  const lista = all('SELECT id, para, assunto, status, erro, anexo_nome, criado_em FROM emails ORDER BY id DESC LIMIT 200');
  res.render('rh/emails', { titulo: 'E-mails enviados', lista, smtp: email.smtpConfigurado() });
});
r.get('/configuracoes/emails/:id', (req, res) => {
  const e = get('SELECT id, para, assunto, corpo, status, erro, anexo_nome, criado_em FROM emails WHERE id = ?', id(req));
  if (!e) return naoEncontrado(res);
  res.render('rh/email', { titulo: e.assunto, e });
});
r.get('/configuracoes/emails/:id/corpo', (req, res) => {
  const e = get('SELECT corpo FROM emails WHERE id = ?', id(req));
  if (!e) return naoEncontrado(res);
  res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'self'");
  res.set('X-Frame-Options', 'SAMEORIGIN');
  res.type('html').send(e.corpo);
});
r.get('/configuracoes/emails/:id/anexo', (req, res) => {
  const e = get('SELECT anexo_nome, anexo FROM emails WHERE id = ?', id(req));
  if (!e || !e.anexo) return naoEncontrado(res);
  res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${e.anexo_nome}"` });
  res.send(Buffer.from(e.anexo));
});

// ======================= Auditoria =======================
r.get('/auditoria', (req, res) => {
  const f = { acao: Object.keys(ACOES).includes(req.query.acao) ? req.query.acao : '', usuario: String(req.query.usuario || '').trim(), de: req.query.de || '', ate: req.query.ate || '' };
  const pagina = Math.max(1, parseInt(req.query.pagina, 10) || 1);
  const where = [];
  const p = [];
  if (f.acao) { where.push('au.acao = ?'); p.push(f.acao); }
  if (f.usuario) { where.push('u.nome LIKE ?'); p.push(`%${f.usuario}%`); }
  if (/^\d{4}-\d{2}-\d{2}$/.test(f.de)) { where.push('au.em >= ?'); p.push(f.de); }
  if (/^\d{4}-\d{2}-\d{2}$/.test(f.ate)) { where.push('au.em < ?'); p.push(U.addDays(f.ate, 1)); }
  const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const total = get(`SELECT COUNT(*) AS n FROM auditoria au LEFT JOIN usuarios u ON u.id = au.usuario_id ${w}`, ...p).n;
  const lista = all(`SELECT au.*, u.nome AS usuario_nome FROM auditoria au LEFT JOIN usuarios u ON u.id = au.usuario_id ${w} ORDER BY au.id DESC LIMIT 50 OFFSET ?`, ...p, (pagina - 1) * 50);
  res.render('rh/auditoria', { titulo: 'Histórico de auditoria', lista, f, ACOES, pagina, paginas: Math.max(1, Math.ceil(total / 50)), total, qs: new URLSearchParams(Object.fromEntries(Object.entries(f).filter(([, v]) => v))).toString() });
});

module.exports = r;
