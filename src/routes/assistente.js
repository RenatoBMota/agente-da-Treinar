'use strict';
// Assistente de agendamento e cadastro de fornecedor, usado pelo comprador (/app) e pelo RH (/rh).
// No RH, o agendamento é feito em nome de um comprador escolhido na etapa de dados.
const { all } = require('../db');
const U = require('../util');
const config = require('../services/config');
const agenda = require('../services/agenda');
const ags = require('../services/agendamentos');
const fornecedores = require('../services/fornecedores');
const penalidades = require('../services/penalidades');
const comprovante = require('../services/comprovante');
const notificacoes = require('../services/notificacoes');
const { audit } = require('../services/auditoria');
const { mesDaQuery } = require('./compartilhado');
const filiais = require('../services/filiais');

function montar(r, { area }) {
  const P = `/${area}`;
  const ehRh = area === 'rh';
  const rascunho = (req) => (req.session.rascunho ||= {});
  const tela = (res, view, dados) => res.render(view, { pref: P, ehRh, ...dados });

  /** Compradores que podem ser responsáveis por um agendamento feito pelo RH. */
  const responsaveis = (req) => [
    { id: req.user.id, nome: `${req.user.nome} (eu mesmo)`, email: req.user.email },
    ...all("SELECT id, nome, email, setor FROM usuarios WHERE perfil = 'comprador' AND status = 'aprovado' ORDER BY nome"),
  ];
  const responsavelValido = (req, id) => responsaveis(req).find((u) => u.id === id) || null;

  r.get('/agendar', (req, res) => {
    if (req.query.novo) req.session.rascunho = {};
    const q = String(req.query.q || '');
    const lista = q ? fornecedores.buscar(q) : fornecedores.buscar('').slice(0, 30);
    tela(res, 'comprador/agendar-fornecedor', { titulo: 'Novo agendamento', q, lista, rasc: rascunho(req), bloqueio: null });
  });

  r.get('/agendar/janela/:id', (req, res) => {
    const j = agenda.janelaComAgendamento(parseInt(req.params.id, 10));
    if (!agenda.reservavel(j) || !filiais.podeAcessar(req.user, j.filial_id)) { req.flash('erro', 'Esta janela não está disponível.'); return res.redirect(`${P}/calendario`); }
    req.session.rascunho = { janelaId: j.id };
    res.redirect(`${P}/agendar`);
  });

  r.post('/agendar/fornecedor', (req, res) => {
    const f = fornecedores.obter(parseInt(req.body.fornecedor_id, 10));
    if (!f) { req.flash('erro', 'Selecione um fornecedor.'); return res.redirect(`${P}/agendar`); }
    const p = penalidades.ativaPorCnpj(f.cnpj);
    if (p) {
      res.status(409);
      return tela(res, 'comprador/agendar-fornecedor', { titulo: 'Novo agendamento', q: f.razao_social, lista: [f], rasc: rascunho(req), bloqueio: { fornecedor: f, penalidade: p } });
    }
    const rs = rascunho(req);
    rs.fornecedorId = f.id;
    const j = rs.janelaId ? agenda.janelaComAgendamento(rs.janelaId) : null;
    res.redirect(agenda.reservavel(j) ? `${P}/agendar/dados` : `${P}/agendar/data`);
  });

  r.get('/agendar/data', (req, res) => {
    const rs = rascunho(req);
    if (!rs.fornecedorId) return res.redirect(`${P}/agendar`);
    const { ano, mes, dia } = mesDaQuery(req.query);
    const ff = filiais.filtro(req.user, req.query.filial);
    const cal = agenda.calendarioMes(ano, mes, { perfil: 'comprador', usuarioId: req.user.id, filialIds: ff.ids });
    cal.multi = ff.multi;
    const janelasDia = dia ? agenda.janelasDisponiveisNoDia(dia, ff.ids) : [];
    tela(res, 'comprador/agendar-data', {
      titulo: 'Novo agendamento', cal, dia, janelasDia, fornecedor: fornecedores.obter(rs.fornecedorId), acao: `${P}/agendar/janela`,
      base: ff.valor ? `${P}/agendar/data?filial=${ff.valor}` : `${P}/agendar/data`, ff, ano, mes,
    });
  });

  r.post('/agendar/janela', (req, res) => {
    const rs = rascunho(req);
    const j = agenda.janelaComAgendamento(parseInt(req.body.janela_id, 10));
    if (!agenda.reservavel(j) || !filiais.podeAcessar(req.user, j.filial_id)) { req.flash('erro', 'Esta janela não está mais disponível.'); return res.redirect(`${P}/agendar/data`); }
    rs.janelaId = j.id;
    delete rs.turmas;
    res.redirect(rs.fornecedorId ? `${P}/agendar/dados` : `${P}/agendar`);
  });

  function contexto(req) {
    const rs = rascunho(req);
    const fornecedor = rs.fornecedorId ? fornecedores.obter(rs.fornecedorId) : null;
    const janela = rs.janelaId ? agenda.janelaComAgendamento(rs.janelaId) : null;
    if (janela) {
      // Turmas escolhidas pelo comprador (padrão: todas as da janela)
      janela.janela_turmas = janela.qtd_turmas;
      if (rs.turmas >= 1 && rs.turmas < janela.qtd_turmas) {
        janela.qtd_turmas = rs.turmas;
        janela.hora_fim = U.horaFim(janela.hora_inicio, janela.duracao_min, janela.intervalo_min, rs.turmas);
      }
      janela.turmas = U.turmasDaJanela(janela);
    }
    const responsavel = ehRh ? responsavelValido(req, rs.compradorId) : null;
    return { rs, fornecedor, janela, responsavel };
  }

  r.get('/agendar/dados', (req, res) => {
    const { rs, fornecedor, janela } = contexto(req);
    if (!fornecedor) return res.redirect(`${P}/agendar`);
    if (!agenda.reservavel(janela)) return res.redirect(`${P}/agendar/data`);
    tela(res, 'comprador/agendar-dados', {
      titulo: 'Novo agendamento', fornecedor, janela, d: rs.dados || { marca: fornecedor.marca || '' }, erros: [], categorias: config.categorias(),
      responsaveis: ehRh ? responsaveis(req) : [], compradorId: rs.compradorId || null, turmasSel: rs.turmas || janela.janela_turmas,
    });
  });

  r.post('/agendar/dados', (req, res) => {
    const { rs, fornecedor, janela } = contexto(req);
    if (!fornecedor || !janela) return res.redirect(`${P}/agendar`);
    const d = Object.fromEntries(['tema', 'categoria', 'descricao', 'objetivo', 'conteudo', 'produtos', 'marca'].map((c) => [c, String(req.body[c] || '').trim()]));
    const erros = ags.validarDados(d);
    const compradorId = parseInt(req.body.comprador_id, 10) || null;
    const turmas = parseInt(req.body.turmas, 10) || janela.janela_turmas;
    if (!(turmas >= 1 && turmas <= janela.janela_turmas)) erros.push('Escolha a quantidade de turmas.');
    if (ehRh && !responsavelValido(req, compradorId)) erros.unshift('Selecione o comprador responsável pelo treinamento.');
    if (erros.length) {
      res.status(400);
      return tela(res, 'comprador/agendar-dados', { titulo: 'Novo agendamento', fornecedor, janela, d, erros, categorias: config.categorias(), responsaveis: ehRh ? responsaveis(req) : [], compradorId, turmasSel: turmas });
    }
    rs.dados = d;
    rs.turmas = turmas;
    if (ehRh) rs.compradorId = compradorId;
    res.redirect(`${P}/agendar/confirmar`);
  });

  r.get('/agendar/confirmar', (req, res) => {
    const { rs, fornecedor, janela, responsavel } = contexto(req);
    if (!fornecedor || !janela || !rs.dados || (ehRh && !responsavel)) return res.redirect(`${P}/agendar`);
    const informativo = comprovante.renderInformativo(config.informativoAtual().texto, janela);
    tela(res, 'comprador/agendar-confirmar', { titulo: 'Confirmar agendamento', fornecedor, janela, d: rs.dados, informativo, erro: null, disponivel: agenda.reservavel(janela), responsavel });
  });

  r.post('/agendar/confirmar', (req, res) => {
    const { rs, fornecedor, janela, responsavel } = contexto(req);
    if (!fornecedor || !janela || !rs.dados || (ehRh && !responsavel)) return res.redirect(`${P}/agendar`);
    const renderErro = (erro) => {
      res.status(409);
      tela(res, 'comprador/agendar-confirmar', {
        titulo: 'Confirmar agendamento', fornecedor, janela, d: rs.dados, erro, responsavel, disponivel: agenda.reservavel(agenda.janelaComAgendamento(janela.id)),
        informativo: comprovante.renderInformativo(config.informativoAtual().texto, janela),
      });
    };
    if (req.body.aceite !== '1') return renderErro('É necessário confirmar os dados e aceitar as orientações do treinamento.');
    try {
      const compradorId = ehRh ? responsavel.id : req.user.id;
      const id = ags.criar({ compradorId, fornecedorId: fornecedor.id, janelaId: janela.id, dados: rs.dados, criadoPor: req.user.id, turmas: rs.turmas });
      delete req.session.rascunho;
      const ag = ags.buscar(id);
      audit(req, 'agendamento_criado', 'agendamento', id, {
        protocolo: ag.protocolo, fornecedor: fornecedor.cnpj, data: ag.data, ...(compradorId !== req.user.id ? { em_nome_de: responsavel.nome } : {}),
      });
      audit(req, 'comprovante_emitido', 'agendamento', id, { versao: 1 });
      notificacoes.confirmado(id);
      req.flash('sucesso', `Agendamento confirmado! Protocolo ${ag.protocolo}. O comprovante foi gerado e enviado por e-mail.`);
      res.redirect(`${P}/agendamentos/${id}`);
    } catch (e) {
      if (!e.regra) throw e;
      renderErro(e.message);
    }
  });

  // ---------- Novo fornecedor ----------
  const formFornecedor = (res, d, erros, origem, duplicado) => tela(res, 'fornecedores/form', {
    titulo: 'Novo fornecedor', d, erros, acao: `${P}/fornecedores/novo`, voltar: origem === 'agendar' ? `${P}/agendar` : `${P}/fornecedores`, origem, duplicado,
  });

  r.get('/fornecedores/novo', (req, res) => formFornecedor(res, {}, [], req.query.voltar === 'agendar' ? 'agendar' : '', null));

  r.post('/fornecedores/novo', (req, res) => {
    const d = fornecedores.normalizar(req.body);
    const { erros, duplicado } = fornecedores.validar(d);
    const origem = req.body.origem === 'agendar' ? 'agendar' : '';
    if (erros.length) { res.status(400); return formFornecedor(res, d, erros, origem, duplicado); }
    const id = fornecedores.criar(d, req.user.id);
    audit(req, 'fornecedor_criado', 'fornecedor', id, { cnpj: d.cnpj, razao_social: d.razao_social });
    req.flash('sucesso', 'Fornecedor cadastrado.');
    if (origem === 'agendar') {
      const rs = rascunho(req);
      rs.fornecedorId = id;
      const j = rs.janelaId ? agenda.janelaComAgendamento(rs.janelaId) : null;
      return res.redirect(agenda.reservavel(j) ? `${P}/agendar/dados` : `${P}/agendar/data`);
    }
    res.redirect(`${P}/fornecedores/${id}`);
  });
}

module.exports = { montar };
