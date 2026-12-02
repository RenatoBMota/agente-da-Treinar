'use strict';
const nodemailer = require('nodemailer');
const { run, all } = require('../db');
const config = require('./config');

let transporter = null;
if (process.env.SMTP_HOST) {
  transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === '1',
    auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
  });
}
const FROM = process.env.SMTP_FROM || 'Training Hub <nao-responda@traininghub.local>';
const BASE_URL = () => process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function layout(titulo, corpoHtml) {
  const empresa = esc(config.getParam('empresa_nome'));
  return `<div style="font-family:Arial,Helvetica,sans-serif;max-width:600px;margin:auto;color:#1f2937">
  <div style="background:#0f3d5e;color:#fff;padding:16px 20px;border-radius:8px 8px 0 0">
    <strong style="font-size:18px">TRAINING HUB</strong><br><span style="font-size:12px;opacity:.85">${empresa}</span>
  </div>
  <div style="border:1px solid #e5e7eb;border-top:0;padding:20px;border-radius:0 0 8px 8px">
    <h2 style="margin-top:0;font-size:18px">${esc(titulo)}</h2>
    ${corpoHtml}
    <p style="font-size:12px;color:#6b7280;margin-top:24px">Mensagem automática. Não responda este e-mail.</p>
  </div></div>`;
}

/**
 * Envia (ou registra) um e-mail. Sem SMTP configurado, a mensagem fica registrada na
 * Caixa de saída (Configurações > E-mails) com status "simulado", útil para homologação.
 */
async function enviar({ para, assunto, titulo, html, anexo }) {
  const destinatarios = [].concat(para).filter(Boolean);
  if (!destinatarios.length) return;
  const corpo = layout(titulo || assunto, html);
  for (const dest of destinatarios) {
    let status = 'simulado';
    let erro = null;
    if (transporter) {
      try {
        await transporter.sendMail({
          from: FROM, to: dest, subject: assunto, html: corpo,
          attachments: anexo ? [{ filename: anexo.nome, content: anexo.conteudo }] : undefined,
        });
        status = 'enviado';
      } catch (e) {
        status = 'erro';
        erro = e.message;
        console.error('[email] falha ao enviar para', dest, e.message);
      }
    }
    run(
      'INSERT INTO emails (para, assunto, corpo, anexo_nome, anexo, status, erro) VALUES (?, ?, ?, ?, ?, ?, ?)',
      dest, assunto, corpo, anexo ? anexo.nome : null, anexo ? anexo.conteudo : null, status, erro,
    );
  }
}

/** Dispara sem bloquear a requisição; erros só vão para o log. */
function enviarAsync(msg) {
  enviar(msg).catch((e) => console.error('[email]', e));
}

/** E-mails do RH. Com filialId, só os usuários do RH com acesso àquela filial (além dos e-mails extras). */
function emailsRh(filialId = null) {
  const extra = String(config.getParam('rh_email_notificacoes') || '').split(/[,;\s]+/).filter(Boolean);
  const rh = all(
    `SELECT email FROM usuarios u WHERE perfil = 'rh' AND status = 'aprovado'
       AND (? IS NULL OR NOT EXISTS (SELECT 1 FROM usuario_filiais x WHERE x.usuario_id = u.id)
            OR EXISTS (SELECT 1 FROM usuario_filiais x WHERE x.usuario_id = u.id AND x.filial_id = ?))`, filialId, filialId,
  ).map((r) => r.email);
  return [...new Set([...extra, ...rh])];
}

module.exports = { enviar, enviarAsync, emailsRh, esc, BASE_URL, smtpConfigurado: () => !!transporter };
