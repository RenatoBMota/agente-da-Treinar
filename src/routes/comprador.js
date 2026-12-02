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
const filiais = require('../services/filiais');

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
  const ff = filiais.filtro(req.user, req.query.filial);
  const cal = agenda.calendarioMes(ano, mes, { perfil: 'comprador', usuarioId: req.user.id, filialIds: ff.ids });
  cal.multi = ff.multi;
  const janelasDia = dia ? cal.semanas.flat().find((d) => d && d.data === dia)?.janelas || [] : [];
  res.render('comprador/calendario', { titulo: 'Calendário', cal, dia, janelasDia, ff, base: ff.valor ? `/app/calendario?filial=${ff.valor}` : '/app/calendario', ano, mes });
});

// ---------- Novo agendamento e novo fornecedor (compartilhados com o RH) ----------
require('./assistente').montar(r, { area: 'app' });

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
  const ffR = filiais.filtro(req.user, '');
  const cal = agenda.calendarioMes(ano, mes, { perfil: 'comprador', usuarioId: req.user.id, filialIds: ffR.ids, ignorarAgId: ag.id });
  cal.multi = ffR.multi;
  res.render('comprador/agendar-data', {
    titulo: `Reagendar ${ag.protocolo}`, cal, dia, janelasDia: dia ? agenda.janelasDisponiveisNoDia(dia, ffR.ids, ag.id) : [],
    fornecedor: fornecedores.obter(ag.fornecedor_id), reagendando: ag,
    acao: `/app/agendamentos/${ag.id}/reagendar`, base: `/app/agendamentos/${ag.id}/reagendar`,
  });
});

r.post('/agendamentos/:id/reagendar', (req, res) => {
  const ag = meuAgendamento(req, res);
  if (!ag) return;
  try {
    const nova = agenda.janelaComAgendamento(parseInt(req.body.janela_id, 10));
    if (nova && !filiais.podeAcessar(req.user, nova.filial_id)) throw new ags.RegraError('Você não tem acesso à filial desta janela.');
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
