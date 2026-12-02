'use strict';
const U = require('../util');
const email = require('./email');
const comprovante = require('./comprovante');

const { esc, BASE_URL } = email;

function tabelaAgendamento(ag) {
  const turmas = U.turmasDaJanela(ag).map((t) => `${t.numero}ª turma: ${U.hBr(t.inicio)}–${U.hBr(t.fim)}`).join('<br>');
  const linhas = [
    ['Protocolo', ag.protocolo],
    ['Status', U.STATUS_AGENDAMENTO[ag.status]],
    ['Fornecedor', `${ag.razao_social} (${U.formatCnpj(ag.cnpj)})`],
    ['Tema', ag.tema],
    ['Filial', [ag.filial_nome, ag.filial_endereco].filter(Boolean).join(' – ')],
    ['Data', `${U.dataBr(ag.data)} – ${U.diaSemana(ag.data)}`],
  ];
  return `<table style="border-collapse:collapse;width:100%;font-size:14px">${linhas
    .map(([k, v]) => `<tr><td style="padding:6px 8px;color:#6b7280;border-bottom:1px solid #eee;width:35%">${k}</td><td style="padding:6px 8px;border-bottom:1px solid #eee"><strong>${esc(v)}</strong></td></tr>`)
    .join('')}<tr><td style="padding:6px 8px;color:#6b7280">Horários</td><td style="padding:6px 8px"><strong>${turmas}</strong></td></tr></table>`;
}

async function anexoComprovante(ag) {
  const c = comprovante.versao(ag.id);
  if (!c) return undefined;
  return { nome: `comprovante-${ag.protocolo}.pdf`, conteudo: await comprovante.gerarPdf(c) };
}

/** Envia aviso sobre um agendamento ao comprador e (quando houver e-mail) ao fornecedor. */
async function sobreAgendamento(agendamentoId, { assunto, titulo, mensagem, anexar = true, paraComprador = true, paraFornecedor = true, paraRh = false }) {
  const ag = comprovante.dadosAgendamento(agendamentoId);
  if (!ag) return;
  const html = `<p>${mensagem}</p>${tabelaAgendamento(ag)}
    <p style="margin-top:16px"><a href="${BASE_URL()}/consulta/${ag.consulta_token}">Consultar agendamento</a></p>`;
  const anexo = anexar ? await anexoComprovante(ag) : undefined;
  const para = [];
  if (paraComprador) para.push(ag.comprador_email);
  if (paraFornecedor && ag.fornecedor_email) para.push(ag.fornecedor_email);
  if (paraRh) para.push(...email.emailsRh(ag.filial_id));
  await email.enviar({ para: [...new Set(para)], assunto: `${assunto} – ${ag.protocolo}`, titulo, html, anexo });
}

function disparar(promise) {
  promise.catch((e) => console.error('[notificacao]', e));
}

module.exports = {
  confirmado: (id) => disparar(sobreAgendamento(id, {
    assunto: 'Reserva confirmada', titulo: 'Treinamento agendado com sucesso',
    mensagem: 'O treinamento abaixo foi agendado. O comprovante com as orientações obrigatórias segue em anexo.',
  })),
  cancelado: (id, motivo, porRh) => disparar(sobreAgendamento(id, {
    assunto: 'Agendamento cancelado', titulo: 'Treinamento cancelado',
    mensagem: `O treinamento abaixo foi cancelado${porRh ? ' pelo RH' : ''}. Motivo: <em>${esc(motivo)}</em>.`,
    paraRh: !porRh,
  })),
  reagendado: (idNovo) => disparar(sobreAgendamento(idNovo, {
    assunto: 'Treinamento reagendado', titulo: 'Treinamento reagendado',
    mensagem: 'O treinamento foi reagendado para a nova data abaixo. O novo comprovante segue em anexo.',
  })),
  alterado: (id, detalhe) => disparar(sobreAgendamento(id, {
    assunto: 'Agendamento alterado', titulo: 'Alteração no agendamento',
    mensagem: `Houve uma alteração no agendamento: ${esc(detalhe)}. Confira o comprovante atualizado.`,
  })),
  bloqueioAfetou: (id, motivo) => disparar(sobreAgendamento(id, {
    assunto: 'Bloqueio administrativo', titulo: 'Agenda bloqueada pelo RH',
    mensagem: `A janela deste treinamento foi bloqueada pelo RH (motivo: <em>${esc(motivo)}</em>) e a reserva foi cancelada. Entre em contato com o comprador para reagendar.`,
  })),
  lembrete: (id, quando, destinos = {}) => sobreAgendamento(id, {
    ...destinos,
    assunto: `Lembrete: treinamento ${quando}`, titulo: `Lembrete de treinamento (${quando})`,
    mensagem: `Este é um lembrete do treinamento agendado ${quando}. Revise as orientações no comprovante em anexo.`,
  }),
  tabelaAgendamento,
};
