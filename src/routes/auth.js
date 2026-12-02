'use strict';
const express = require('express');
const bcrypt = require('bcryptjs');
const { get, run } = require('../db');
const U = require('../util');
const config = require('../services/config');
const email = require('../services/email');
const { audit } = require('../services/auditoria');
const permissoes = require('../services/permissoes');
const { limiteLogin, encerrarSessoes } = require('../middleware');

const r = express.Router();
const esc = email.esc;

const home = (u) => (u.perfil === 'rh' ? '/rh' : '/app');

r.get('/', (req, res) => res.redirect(req.user ? home(req.user) : '/login'));

r.get('/login', (req, res) => {
  if (req.user && !req.user.senha_temporaria) return res.redirect(home(req.user));
  res.render('auth/login', { titulo: 'Entrar', email: '' });
});

r.post('/login', (req, res) => {
  const emailInf = String(req.body.email || '').trim().toLowerCase();
  const senha = String(req.body.senha || '');
  const lim = limiteLogin(`${req.ip}|${emailInf}`);
  const falha = (msg) => res.status(401).render('auth/login', { titulo: 'Entrar', email: emailInf, erro: msg });
  if (lim.bloqueado) return falha('Muitas tentativas. Aguarde 15 minutos e tente novamente.');
  const u = get('SELECT * FROM usuarios WHERE email = ?', emailInf);
  if (!u || !u.senha_hash || !bcrypt.compareSync(senha, u.senha_hash)) {
    lim.falhou();
    audit(req, 'login_falha', 'usuario', u ? u.id : null, { email: emailInf });
    // Usuário pendente sem senha ainda: orienta sem revelar se o e-mail existe para outros casos
    if (u && u.status === 'pendente') return falha('Seu cadastro ainda está aguardando aprovação do RH.');
    return falha('E-mail ou senha inválidos.');
  }
  if (u.status === 'pendente') return falha('Seu cadastro ainda está aguardando aprovação do RH.');
  if (u.status === 'recusado') return falha('Sua solicitação de acesso foi recusada. Procure o RH.');
  if (u.status === 'bloqueado') return falha('Seu acesso está bloqueado. Procure o RH.');
  lim.limpar();
  const voltar = req.session.voltar;
  req.session.regenerate((err) => {
    if (err) return falha('Erro ao iniciar sessão. Tente novamente.');
    req.session.uid = u.id;
    req.user = u;
    run("UPDATE usuarios SET ultimo_acesso = datetime('now','localtime') WHERE id = ?", u.id);
    audit(req, 'login', 'usuario', u.id);
    if (u.senha_temporaria) return res.redirect('/trocar-senha');
    res.redirect(voltar && voltar.startsWith('/') && !voltar.startsWith('//') ? voltar : home(u));
  });
});

r.post('/logout', (req, res) => {
  if (req.user) audit(req, 'logout', 'usuario', req.user.id);
  req.session.destroy(() => res.redirect('/login'));
});

// ---------- Cadastro autônomo ----------
const camposCadastro = ['nome', 'email', 'setor', 'cargo', 'matricula', 'telefone'];
r.get('/cadastro', (req, res) => {
  res.render('auth/cadastro', { titulo: 'Cadastre-se', d: {}, erros: [], matriculaObrigatoria: config.getParam('matricula_obrigatoria') === '1' });
});

r.post('/cadastro', (req, res) => {
  const d = Object.fromEntries(camposCadastro.map((c) => [c, String(req.body[c] || '').trim()]));
  d.email = d.email.toLowerCase();
  const matriculaObrigatoria = config.getParam('matricula_obrigatoria') === '1';
  const erros = [];
  if (!d.nome || d.nome.split(/\s+/).length < 2) erros.push('Informe o nome completo.');
  if (!U.emailValido(d.email)) erros.push('Informe um e-mail corporativo válido.');
  else if (get('SELECT 1 FROM usuarios WHERE email = ?', d.email)) erros.push('Já existe um cadastro com este e-mail. Use "Esqueceu sua senha?" ou consulte o status da solicitação.');
  if (!d.setor) erros.push('Informe o setor.');
  if (!d.cargo) erros.push('Informe o cargo.');
  if (matriculaObrigatoria && !d.matricula) erros.push('Informe a matrícula.');
  if (erros.length) return res.status(400).render('auth/cadastro', { titulo: 'Cadastre-se', d, erros, matriculaObrigatoria });
  const ins = run(
    "INSERT INTO usuarios (nome, email, setor, cargo, matricula, telefone, perfil, perfil_id, status) VALUES (?, ?, ?, ?, ?, ?, 'comprador', ?, 'pendente')",
    d.nome, d.email, d.setor, d.cargo, d.matricula || null, d.telefone || null, permissoes.perfilBase('comprador').id,
  );
  const id = Number(ins.lastInsertRowid);
  audit(req, 'cadastro_solicitado', 'usuario', id, { email: d.email });
  email.enviarAsync({
    para: d.email, assunto: 'Solicitação de cadastro recebida', titulo: 'Recebemos sua solicitação',
    html: `<p>Olá, ${esc(d.nome)}.</p><p>Sua solicitação de acesso ao Training Hub foi registrada e está aguardando aprovação do RH. Você receberá um e-mail quando o acesso for liberado.</p>`,
  });
  email.enviarAsync({
    para: email.emailsRh(), assunto: 'Nova solicitação de acesso', titulo: 'Nova solicitação de acesso',
    html: `<p><strong>${esc(d.nome)}</strong> (${esc(d.email)}) – ${esc(d.setor)} / ${esc(d.cargo)} solicitou acesso.</p>
           <p><a href="${email.BASE_URL()}/rh/solicitacoes">Analisar solicitações</a></p>`,
  });
  res.render('auth/mensagem', {
    titulo: 'Solicitação enviada',
    icone: 'ok',
    mensagem: 'Solicitação realizada com sucesso! Seu cadastro está aguardando aprovação do RH. Você receberá uma notificação quando seu acesso for liberado.',
  });
});

// ---------- Consulta de status da solicitação ----------
r.get('/status-solicitacao', (req, res) => res.render('auth/status', { titulo: 'Status da solicitação', resultado: null }));
r.post('/status-solicitacao', (req, res) => {
  const u = get('SELECT status, criado_em, justificativa FROM usuarios WHERE email = ?', String(req.body.email || '').trim().toLowerCase());
  const map = { pendente: 'Pendente – aguardando análise do RH', aprovado: 'Aprovado – acesso liberado', recusado: 'Recusado', bloqueado: 'Bloqueado' };
  res.render('auth/status', {
    titulo: 'Status da solicitação',
    resultado: u ? { status: u.status, rotulo: map[u.status], data: u.criado_em, justificativa: u.status === 'recusado' ? u.justificativa : null } : { status: 'nenhum', rotulo: 'Nenhuma solicitação encontrada para este e-mail.' },
  });
});

// ---------- Troca obrigatória / voluntária de senha ----------
function exigeSessao(req, res, next) {
  if (!req.user) return res.redirect('/login');
  next();
}
r.get('/trocar-senha', exigeSessao, (req, res) => res.render('auth/trocar-senha', { titulo: 'Alterar senha', erros: [] }));
r.post('/trocar-senha', exigeSessao, (req, res) => {
  const { atual, nova, confirmacao } = req.body;
  const erros = [];
  if (!bcrypt.compareSync(String(atual || ''), req.user.senha_hash)) erros.push('Senha atual incorreta.');
  if (!U.senhaForte(nova)) erros.push('A nova senha deve ter no mínimo 8 caracteres, com letras e números.');
  if (nova !== confirmacao) erros.push('A confirmação não confere com a nova senha.');
  if (nova === atual) erros.push('A nova senha deve ser diferente da atual.');
  if (nova === config.getParam('senha_temp_padrao')) erros.push('A nova senha não pode ser igual à senha temporária padrão.');
  if (erros.length) return res.status(400).render('auth/trocar-senha', { titulo: 'Alterar senha', erros });
  run('UPDATE usuarios SET senha_hash = ?, senha_temporaria = 0 WHERE id = ?', bcrypt.hashSync(nova, 10), req.user.id);
  audit(req, 'senha_alterada', 'usuario', req.user.id);
  req.flash('sucesso', 'Senha alterada com sucesso.');
  res.redirect(home(req.user));
});

// ---------- Recuperação de senha ----------
r.get('/esqueci-senha', (req, res) => res.render('auth/esqueci', { titulo: 'Recuperar senha', enviado: false }));
r.post('/esqueci-senha', (req, res) => {
  const em = String(req.body.email || '').trim().toLowerCase();
  const u = get("SELECT * FROM usuarios WHERE email = ? AND status = 'aprovado'", em);
  if (u) {
    const tk = U.token(32);
    const validade = config.getInt('reset_validade_min');
    run("UPDATE tokens SET usado_em = datetime('now','localtime') WHERE usuario_id = ? AND tipo = 'reset' AND usado_em IS NULL", u.id);
    run(
      `INSERT INTO tokens (usuario_id, tipo, token_hash, expira_em) VALUES (?, 'reset', ?, datetime('now','localtime', ?))`,
      u.id, U.sha256(tk), `+${validade} minutes`,
    );
    audit(req, 'senha_recuperacao', 'usuario', u.id);
    email.enviarAsync({
      para: u.email, assunto: 'Recuperação de senha', titulo: 'Redefinição de senha',
      html: `<p>Olá, ${esc(u.nome)}.</p><p>Recebemos um pedido para redefinir sua senha. O link abaixo é válido por ${validade} minutos e só pode ser usado uma vez:</p>
             <p><a href="${email.BASE_URL()}/redefinir-senha/${tk}" style="background:#0f3d5e;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none">Definir nova senha</a></p>
             <p>Se você não fez esse pedido, ignore este e-mail.</p>`,
    });
  }
  // Resposta idêntica em todos os casos para não revelar quais e-mails existem
  res.render('auth/esqueci', { titulo: 'Recuperar senha', enviado: true });
});

function tokenValido(tk) {
  return get(
    "SELECT t.*, u.nome FROM tokens t JOIN usuarios u ON u.id = t.usuario_id WHERE t.token_hash = ? AND t.tipo = 'reset' AND t.usado_em IS NULL AND t.expira_em > datetime('now','localtime') AND u.status = 'aprovado'",
    U.sha256(tk),
  );
}
r.get('/redefinir-senha/:token', (req, res) => {
  const t = tokenValido(req.params.token);
  if (!t) return res.render('auth/mensagem', { titulo: 'Link inválido', icone: 'erro', mensagem: 'Este link de recuperação expirou ou já foi utilizado. Solicite um novo em "Esqueceu sua senha?".' });
  res.render('auth/redefinir', { titulo: 'Definir nova senha', token: req.params.token, erros: [] });
});
r.post('/redefinir-senha/:token', (req, res) => {
  const t = tokenValido(req.params.token);
  if (!t) return res.render('auth/mensagem', { titulo: 'Link inválido', icone: 'erro', mensagem: 'Este link de recuperação expirou ou já foi utilizado.' });
  const { nova, confirmacao } = req.body;
  const erros = [];
  if (!U.senhaForte(nova)) erros.push('A nova senha deve ter no mínimo 8 caracteres, com letras e números.');
  if (nova !== confirmacao) erros.push('A confirmação não confere.');
  if (nova === config.getParam('senha_temp_padrao')) erros.push('Escolha uma senha diferente da senha temporária padrão.');
  if (erros.length) return res.status(400).render('auth/redefinir', { titulo: 'Definir nova senha', token: req.params.token, erros });
  run('UPDATE usuarios SET senha_hash = ?, senha_temporaria = 0 WHERE id = ?', bcrypt.hashSync(nova, 10), t.usuario_id);
  run("UPDATE tokens SET usado_em = datetime('now','localtime') WHERE id = ?", t.id);
  encerrarSessoes(t.usuario_id);
  audit({ user: { id: t.usuario_id }, ip: req.ip }, 'senha_redefinida', 'usuario', t.usuario_id);
  res.render('auth/mensagem', { titulo: 'Senha redefinida', icone: 'ok', mensagem: 'Sua senha foi alterada. Faça login com a nova senha.', link: { href: '/login', texto: 'Ir para o login' } });
});

module.exports = r;
module.exports.home = home;
