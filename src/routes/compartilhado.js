'use strict';
const U = require('../util');
const comprovante = require('../services/comprovante');
const { audit } = require('../services/auditoria');

/** Envia o PDF de uma versão do comprovante (a mais recente por padrão). */
async function enviarPdf(req, res, ag) {
  const v = req.query.v ? parseInt(req.query.v, 10) : null;
  const c = comprovante.versao(ag.id, v);
  if (!c) return res.status(404).render('erro', { titulo: 'Comprovante não encontrado', mensagem: 'Versão inexistente.' });
  const pdf = await comprovante.gerarPdf(c);
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': `${req.query.download ? 'attachment' : 'inline'}; filename="comprovante-${ag.protocolo}-v${c.versao}.pdf"`,
    'Cache-Control': 'private, no-store',
  });
  res.send(pdf);
}

/** Lê ano/mês/dia da query string, com padrão no mês corrente. */
function mesDaQuery(q) {
  const hoje = new Date();
  let ano = parseInt(q.ano, 10);
  let mes = parseInt(q.mes, 10);
  if (!(ano >= 2000 && ano <= 2100)) ano = hoje.getFullYear();
  if (!(mes >= 1 && mes <= 12)) mes = hoje.getMonth() + 1;
  const dia = /^\d{4}-\d{2}-\d{2}$/.test(q.dia || '') ? q.dia : null;
  if (dia) { const d = U.parseDate(dia); return { ano: d.getFullYear(), mes: d.getMonth() + 1, dia }; }
  return { ano, mes, dia };
}

function reemitir(req, agId, motivo) {
  const c = comprovante.emitir(agId, { motivo, usuarioId: req.user.id });
  audit(req, 'comprovante_reemitido', 'agendamento', agId, { versao: c.versao, motivo });
  return c;
}

module.exports = { enviarPdf, mesDaQuery, reemitir };
