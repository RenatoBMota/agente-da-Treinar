'use strict';
const express = require('express');
const { get, run } = require('../db');
const U = require('../util');
const config = require('../services/config');
const agenda = require('../services/agenda');
const ags = require('../services/agendamentos');
const fornecedores = require('../services/fornecedores');
const penalidades = require('../services/penalidades');
const comprovante = require('../services/comprovante');
const notificacoes = require('../services/notificacoes');
const { audit } = require('../services/auditoria');
const { enviarPdf, mesDaQuery } = require('./compartilhado');
const { permissaoPorRota } = require('../middleware');

const r = express.Router();

/** Permissões das funções do comprador (o restante fica sempre liberado). */
r.use(permissaoPorRota((metodo, caminho) => {
  const [a, b, c] = caminho.split('/').filter(Boolean);
  if (a === 'agendar') return 'app.agendar';
  if (a === 'agendamentos' && ['cancelar', 'reagendar'].includes(c)) return 'app.cancelar';
  if (a === 'fornecedores' && (b === 'novo' || c === 'editar')) return 'app.fornecedores';
  return null;
}));

function meuAgendamento(req, res) {
  const ag = ags.buscar(parseInt(req.params.id, 10));
  if (!ag || ag.comprador_id !== req.user.id) {
    res.status(404).render('erro', { titulo: 'Não encontrado', mensagem: 'Agendamento não encontrado.' });
    return null;
  }
  return ag;
}

// ---------- Início ----------
r.get('/', (req, res) => {
  const hoje = U.isoDate();
  const proximos = ags.listar({ compradorId: req.user.id, status: ['agendado', 'confirmado'], de: hoje, ordem: 'asc' });
  const historico = ags.listar({ compradorId: req.user.id }).filter((a) => !proximos.some((p) => p.id === a.id)).slice(0, 8);
  const todos = ags.listar({ compradorId: req.user.id });
  const contagem = {};
  for (const a of todos) contagem[a.status] = (contagem[a.status] || 0) + 1;
  res.render('comprador/inicio', { titulo: 'Início', proximos, historico, contagem, total: todos.length });
});

// ---------- Calendário ----------
r.get('/calendario', (req, res) => {
  const { ano, mes, dia } = mesDaQuery(req.query);
  const cal = agenda.calendarioMes(ano, mes, { perfil: 'comprador', usuarioId: req.user.id });
  const janelasDia = dia ? cal.semanas.flat().find((d) => d && d.data === dia)?.janelas || [] : [];
  res.render('comprador/calendario', { titulo: 'Calendário', cal, dia, janelasDia });
});

// ---------- Novo agendamento (assistente em etapas) ----------
const rascunho = (req) => (req.session.rascunho ||= {});

r.get('/agendar', (req, res) => {
  if (req.query.novo) req.session.rascunho = {};
  const q = String(req.query.q || '');
  const lista = q ? fornecedores.buscar(q) : fornecedores.buscar('').slice(0, 30);
  res.render('comprador/agendar-fornecedor', { titulo: 'Novo agendamento', q, lista, rasc: rascunho(req), bloqueio: null });
});

r.get('/agendar/janela/:id', (req, res) => {
  const j = agenda.janelaComAgendamento(parseInt(req.params.id, 10));
  if (!agenda.reservavel(j)) { req.flash('erro', 'Esta janela não está disponível.'); return res.redirect('/app/calendario'); }
  req.session.rascunho = { janelaId: j.id };
  res.redirect('/app/agendar');
});

r.post('/agendar/fornecedor', (req, res) => {
  const f = fornecedores.obter(parseInt(req.body.fornecedor_id, 10));
  if (!f) { req.flash('erro', 'Selecione um fornecedor.'); return res.redirect('/app/agendar'); }
  const p = penalidades.ativaPorCnpj(f.cnpj);
  if (p) {
    return res.status(409).render('comprador/agendar-fornecedor', {
      titulo: 'Novo agendamento', q: f.razao_social, lista: [f], rasc: rascunho(req), bloqueio: { fornecedor: f, penalidade: p },
    });
  }
  const rs = rascunho(req);
  rs.fornecedorId = f.id;
  const j = rs.janelaId ? agenda.janelaComAgendamento(rs.janelaId) : null;
  res.redirect(agenda.reservavel(j) ? '/app/agendar/dados' : '/app/agendar/data');
});

r.get('/agendar/data', (req, res) => {
  const rs = rascunho(req);
  if (!rs.fornecedorId) return res.redirect('/app/agendar');
  const { ano, mes, dia } = mesDaQuery(req.query);
  const cal = agenda.calendarioMes(ano, mes, { perfil: 'comprador', usuarioId: req.user.id });
  const janelasDia = dia ? agenda.janelasDisponiveisNoDia(dia) : [];
  res.render('comprador/agendar-data', { titulo: 'Novo agendamento', cal, dia, janelasDia, fornecedor: fornecedores.obter(rs.fornecedorId), acao: '/app/agendar/janela', base: '/app/agendar/data' });
});

r.post('/agendar/janela', (req, res) => {
  const rs = rascunho(req);
  const j = agenda.janelaComAgendamento(parseInt(req.body.janela_id, 10));
  if (!agenda.reservavel(j)) { req.flash('erro', 'Esta janela não está mais disponível.'); return res.redirect('/app/agendar/data'); }
  rs.janelaId = j.id;
  res.redirect(rs.fornecedorId ? '/app/agendar/dados' : '/app/agendar');
});

function contextoRascunho(req) {
  const rs = rascunho(req);
  const fornecedor = rs.fornecedorId ? fornecedores.obter(rs.fornecedorId) : null;
  const janela = rs.janelaId ? agenda.janelaComAgendamento(rs.janelaId) : null;
  if (janela) janela.turmas = U.turmasDaJanela(janela);
  return { rs, fornecedor, janela };
}

r.get('/agendar/dados', (req, res) => {
  const { rs, fornecedor, janela } = contextoRascunho(req);
  if (!fornecedor) return res.redirect('/app/agendar');
  if (!agenda.reservavel(janela)) return res.redirect('/app/agendar/data');
  res.render('comprador/agendar-dados', { titulo: 'Novo agendamento', fornecedor, janela, d: rs.dados || { marca: fornecedor.marca || '' }, erros: [], categorias: config.categorias() });
});

r.post('/agendar/dados', (req, res) => {
  const { rs, fornecedor, janela } = contextoRascunho(req);
  if (!fornecedor || !janela) return res.redirect('/app/agendar');
  const d = Object.fromEntries(['tema', 'categoria', 'descricao', 'objetivo', 'conteudo', 'produtos', 'marca'].map((c) => [c, String(req.body[c] || '').trim()]));
  const erros = ags.validarDados(d);
  if (erros.length) return res.status(400).render('comprador/agendar-dados', { titulo: 'Novo agendamento', fornecedor, janela, d, erros, categorias: config.categorias() });
  rs.dados = d;
  res.redirect('/app/agendar/confirmar');
});

r.get('/agendar/confirmar', (req, res) => {
  const { rs, fornecedor, janela } = contextoRascunho(req);
  if (!fornecedor || !janela || !rs.dados) return res.redirect('/app/agendar');
  const informativo = comprovante.renderInformativo(config.informativoAtual().texto, janela);
  res.render('comprador/agendar-confirmar', { titulo: 'Confirmar agendamento', fornecedor, janela, d: rs.dados, informativo, erro: null, disponivel: agenda.reservavel(janela) });
});

r.post('/agendar/confirmar', (req, res) => {
  const { rs, fornecedor, janela } = contextoRascunho(req);
  if (!fornecedor || !janela || !rs.dados) return res.redirect('/app/agendar');
  const renderErro = (erro) => res.status(409).render('comprador/agendar-confirmar', {
    titulo: 'Confirmar agendamento', fornecedor, janela, d: rs.dados, erro, disponivel: agenda.reservavel(agenda.janelaComAgendamento(janela.id)),
    informativo: comprovante.renderInformativo(config.informativoAtual().texto, janela),
  });
  if (req.body.aceite !== '1') return renderErro('É necessário confirmar os dados e aceitar as orientações do treinamento.');
  try {
    const id = ags.criar({ compradorId: req.user.id, fornecedorId: fornecedor.id, janelaId: janela.id, dados: rs.dados });
    delete req.session.rascunho;
    const ag = ags.buscar(id);
    audit(req, 'agendamento_criado', 'agendamento', id, { protocolo: ag.protocolo, fornecedor: fornecedor.cnpj, data: ag.data });
    audit(req, 'comprovante_emitido', 'agendamento', id, { versao: 1 });
    notificacoes.confirmado(id);
    req.flash('sucesso', `Agendamento confirmado! Protocolo ${ag.protocolo}. O comprovante foi gerado e enviado por e-mail.`);
    res.redirect(`/app/agendamentos/${id}`);
  } catch (e) {
    if (!e.regra) throw e;
    renderErro(e.message);
  }
});

// ---------- Meus agendamentos ----------
r.get('/agendamentos', (req, res) => {
  const filtro = String(req.query.filtro || 'todos');
  const mapa = { proximos: ['agendado', 'confirmado'], realizados: ['realizado'], cancelados: ['cancelado_fornecedor', 'cancelado_empresa', 'nao_compareceu', 'reagendado'] };
  const lista = ags.listar({ compradorId: req.user.id, status: mapa[filtro], protocolo: req.query.protocolo || null });
  res.render('comprador/agendamentos', { titulo: 'Meus agendamentos', lista, filtro });
});

r.get('/agendamentos/:id', (req, res) => {
  const ag = meuAgendamento(req, res);
  if (!ag) return;
  const antecedencia = config.getInt('cancel_antecedencia_horas');
  const horas = ags.horasAteInicio(ag);
  res.render('agendamento', {
    titulo: `Agendamento ${ag.protocolo}`, ag, turmas: U.turmasDaJanela(ag), versoes: comprovante.versoes(ag.id),
    base: `/app/agendamentos/${ag.id}`, voltar: '/app/agendamentos',
    podeCancelar: U.STATUS_ATIVOS.includes(ag.status) && horas > 0 && req.user.permissoes.has('app.cancelar'),
    podeReagendar: U.STATUS_ATIVOS.includes(ag.status) && horas >= antecedencia && req.user.permissoes.has('app.cancelar'),
    classificacao: U.STATUS_ATIVOS.includes(ag.status) && horas > 0 ? ags.classificarCancelamento(ag) : null,
    antecedencia, mesesPenalidade: config.getInt('penalidade_meses'), foraPrazoAuto: config.getParam('penalidade_fora_prazo') === 'automatica',
    penalidade: penalidades.ativaPorCnpj(ag.cnpj), relacionados: relacionados(ag),
  });
});

function relacionados(ag) {
  return {
    de: ag.reagendado_de ? get('SELECT id, protocolo FROM agendamentos WHERE id = ?', ag.reagendado_de) : null,
    para: ag.reagendado_para ? get('SELECT id, protocolo FROM agendamentos WHERE id = ?', ag.reagendado_para) : null,
  };
}

r.get('/agendamentos/:id/comprovante.pdf', async (req, res, next) => {
  const ag = meuAgendamento(req, res);
  if (!ag) return;
  enviarPdf(req, res, ag).catch(next);
});

r.post('/agendamentos/:id/enviar-comprovante', (req, res) => {
  const ag = meuAgendamento(req, res);
  if (!ag) return;
  notificacoes.alterado(ag.id, 'reenvio do comprovante solicitado pelo comprador');
  req.flash('sucesso', 'Comprovante reenviado por e-mail para você e para o fornecedor.');
  res.redirect(`/app/agendamentos/${ag.id}`);
});

r.post('/agendamentos/:id/cancelar', (req, res) => {
  const ag = meuAgendamento(req, res);
  if (!ag) return;
  try {
    const resultado = ags.cancelarPeloComprador({ agendamentoId: ag.id, comprador: req.user, motivo: req.body.motivo });
    audit(req, 'agendamento_cancelado', 'agendamento', ag.id, { protocolo: ag.protocolo, situacao: resultado.situacao, motivo: req.body.motivo });
    if (resultado.penalidade) {
      audit(req, 'penalidade_aplicada', 'penalidade', resultado.penalidade.id, { cnpj: ag.cnpj, fim: resultado.penalidade.fim, automatica: true });
      req.flash('aviso', `Cancelamento registrado. Por ter sido feito ${resultado.situacao === 'no_dia' ? 'no dia do treinamento' : 'fora do prazo'}, o fornecedor ficou impedido de agendar até ${U.dataBr(resultado.penalidade.fim)}.`);
    } else if (resultado.situacao === 'fora_do_prazo') {
      req.flash('aviso', 'Cancelamento registrado fora do prazo mínimo. O RH será notificado e poderá aplicar penalidade.');
    } else {
      req.flash('sucesso', 'Agendamento cancelado dentro do prazo. A janela foi liberada.');
    }
    notificacoes.cancelado(ag.id, req.body.motivo, false);
  } catch (e) {
    if (!e.regra) throw e;
    req.flash('erro', e.message);
  }
  res.redirect(`/app/agendamentos/${ag.id}`);
});

r.get('/agendamentos/:id/reagendar', (req, res) => {
  const ag = meuAgendamento(req, res);
  if (!ag) return;
  const antecedencia = config.getInt('cancel_antecedencia_horas');
  if (!U.STATUS_ATIVOS.includes(ag.status) || ags.horasAteInicio(ag) < antecedencia) {
    req.flash('erro', `O reagendamento só é permitido para agendamentos ativos e com ${antecedencia}h de antecedência.`);
    return res.redirect(`/app/agendamentos/${ag.id}`);
  }
  const { ano, mes, dia } = mesDaQuery(req.query);
  const cal = agenda.calendarioMes(ano, mes, { perfil: 'comprador', usuarioId: req.user.id });
  res.render('comprador/agendar-data', {
    titulo: `Reagendar ${ag.protocolo}`, cal, dia, janelasDia: dia ? agenda.janelasDisponiveisNoDia(dia) : [],
    fornecedor: fornecedores.obter(ag.fornecedor_id), reagendando: ag,
    acao: `/app/agendamentos/${ag.id}/reagendar`, base: `/app/agendamentos/${ag.id}/reagendar`,
  });
});

r.post('/agendamentos/:id/reagendar', (req, res) => {
  const ag = meuAgendamento(req, res);
  if (!ag) return;
  try {
    const { novoId } = ags.reagendar({ agendamentoId: ag.id, usuario: req.user, novaJanelaId: parseInt(req.body.janela_id, 10) });
    const novo = ags.buscar(novoId);
    audit(req, 'agendamento_reagendado', 'agendamento', ag.id, { de: ag.protocolo, para: novo.protocolo, nova_data: novo.data });
    notificacoes.reagendado(novoId);
    req.flash('sucesso', `Treinamento reagendado para ${U.dataBr(novo.data)}. Novo protocolo: ${novo.protocolo}.`);
    res.redirect(`/app/agendamentos/${novoId}`);
  } catch (e) {
    if (!e.regra) throw e;
    req.flash('erro', e.message);
    res.redirect(`/app/agendamentos/${ag.id}/reagendar`);
  }
});

// ---------- Fornecedores ----------
r.get('/fornecedores', (req, res) => {
  const q = String(req.query.q || '');
  const lista = fornecedores.buscar(q).map((f) => ({ ...f, penalidade: penalidades.ativaPorCnpj(f.cnpj) }));
  res.render('fornecedores/lista', { titulo: 'Fornecedores', q, lista, base: '/app/fornecedores' });
});

r.get('/fornecedores/novo', (req, res) => {
  res.render('fornecedores/form', { titulo: 'Novo fornecedor', d: {}, erros: [], acao: '/app/fornecedores/novo', voltar: req.query.voltar === 'agendar' ? '/app/agendar' : '/app/fornecedores', origem: req.query.voltar || '', duplicado: null });
});

r.post('/fornecedores/novo', (req, res) => {
  const d = fornecedores.normalizar(req.body);
  const { erros, duplicado } = fornecedores.validar(d);
  const origem = req.body.origem || '';
  if (erros.length) {
    return res.status(400).render('fornecedores/form', { titulo: 'Novo fornecedor', d, erros, acao: '/app/fornecedores/novo', voltar: origem === 'agendar' ? '/app/agendar' : '/app/fornecedores', origem, duplicado });
  }
  const id = fornecedores.criar(d, req.user.id);
  audit(req, 'fornecedor_criado', 'fornecedor', id, { cnpj: d.cnpj, razao_social: d.razao_social });
  req.flash('sucesso', 'Fornecedor cadastrado.');
  if (origem === 'agendar') {
    rascunho(req).fornecedorId = id;
    const j = rascunho(req).janelaId ? agenda.janelaComAgendamento(rascunho(req).janelaId) : null;
    return res.redirect(agenda.reservavel(j) ? '/app/agendar/dados' : '/app/agendar/data');
  }
  res.redirect(`/app/fornecedores/${id}`);
});

r.get('/fornecedores/:id', (req, res) => {
  const f = fornecedores.obter(parseInt(req.params.id, 10));
  if (!f) return res.status(404).render('erro', { titulo: 'Não encontrado', mensagem: 'Fornecedor não encontrado.' });
  res.render('fornecedores/detalhe', {
    titulo: f.razao_social, f, base: '/app/fornecedores', historico: fornecedores.historico(f.id),
    agendamentos: ags.listar({ fornecedorId: f.id, compradorId: req.user.id }), penalidade: penalidades.ativaPorCnpj(f.cnpj), penalidadesLista: null,
  });
});

r.get('/fornecedores/:id/editar', (req, res) => {
  const f = fornecedores.obter(parseInt(req.params.id, 10));
  if (!f) return res.status(404).render('erro', { titulo: 'Não encontrado', mensagem: 'Fornecedor não encontrado.' });
  res.render('fornecedores/form', { titulo: 'Editar fornecedor', d: f, erros: [], acao: `/app/fornecedores/${f.id}/editar`, voltar: `/app/fornecedores/${f.id}`, origem: '', duplicado: null });
});

r.post('/fornecedores/:id/editar', (req, res) => {
  const f = fornecedores.obter(parseInt(req.params.id, 10));
  if (!f) return res.status(404).render('erro', { titulo: 'Não encontrado', mensagem: 'Fornecedor não encontrado.' });
  const d = fornecedores.normalizar(req.body);
  const { erros } = fornecedores.validar(d, f.id);
  if (erros.length) return res.status(400).render('fornecedores/form', { titulo: 'Editar fornecedor', d: { ...d, id: f.id }, erros, acao: `/app/fornecedores/${f.id}/editar`, voltar: `/app/fornecedores/${f.id}`, origem: '', duplicado: null });
  const mudou = fornecedores.atualizar(f.id, d, req.user.id);
  if (mudou.length) audit(req, 'fornecedor_editado', 'fornecedor', f.id, { campos: mudou });
  req.flash('sucesso', mudou.length ? 'Fornecedor atualizado.' : 'Nenhuma alteração.');
  res.redirect(`/app/fornecedores/${f.id}`);
});

// ---------- Meus dados ----------
r.get('/meus-dados', (req, res) => res.render('comprador/meus-dados', { titulo: 'Meus dados', erros: [] }));
r.post('/meus-dados', (req, res) => {
  const setor = String(req.body.setor || '').trim();
  const cargo = String(req.body.cargo || '').trim();
  const telefone = String(req.body.telefone || '').trim();
  if (!setor || !cargo) return res.status(400).render('comprador/meus-dados', { titulo: 'Meus dados', erros: ['Setor e cargo são obrigatórios.'] });
  run('UPDATE usuarios SET setor = ?, cargo = ?, telefone = ? WHERE id = ?', setor, cargo, telefone || null, req.user.id);
  audit(req, 'dados_atualizados', 'usuario', req.user.id);
  req.flash('sucesso', 'Dados atualizados.');
  res.redirect('/app/meus-dados');
});

module.exports = r;
