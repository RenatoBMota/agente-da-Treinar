'use strict';
const session = require('express-session');
const crypto = require('node:crypto');
const { get, run, all } = require('./db');
const U = require('./util');
const config = require('./services/config');
const permissoes = require('./services/permissoes');
const filiais = require('./services/filiais');

/** Armazena as sessões no próprio SQLite (sobrevivem a reinícios do servidor). */
class SqliteStore extends session.Store {
  get(sid, cb) {
    try {
      const r = get('SELECT dados, expira FROM sessoes WHERE sid = ?', sid);
      if (!r || r.expira < Date.now()) return cb(null, null);
      cb(null, JSON.parse(r.dados));
    } catch (e) { cb(e); }
  }
  set(sid, sess, cb) {
    try {
      const expira = sess.cookie && sess.cookie.expires ? new Date(sess.cookie.expires).getTime() : Date.now() + 8 * 3600 * 1000;
      run('INSERT INTO sessoes (sid, dados, expira) VALUES (?, ?, ?) ON CONFLICT(sid) DO UPDATE SET dados = excluded.dados, expira = excluded.expira',
        sid, JSON.stringify(sess), expira);
      cb && cb(null);
    } catch (e) { cb && cb(e); }
  }
  destroy(sid, cb) {
    try { run('DELETE FROM sessoes WHERE sid = ?', sid); cb && cb(null); } catch (e) { cb && cb(e); }
  }
  touch(sid, sess, cb) { this.set(sid, sess, cb); }
}

function sessao() {
  let secret = process.env.SESSION_SECRET;
  if (!secret) {
    secret = config.getParam('session_secret_auto');
    if (!secret) { secret = crypto.randomBytes(32).toString('hex'); config.setParam('session_secret_auto', secret); }
  }
  return session({
    store: new SqliteStore(),
    secret,
    name: 'th.sid',
    resave: false,
    saveUninitialized: false,
    rolling: true,
    cookie: { httpOnly: true, sameSite: 'lax', secure: process.env.COOKIE_SECURE === '1', maxAge: 8 * 3600 * 1000 },
  });
}

function flash(req, res, next) {
  req.flash = (tipo, msg) => { (req.session.flash ||= []).push({ tipo, msg }); };
  res.locals.flash = req.session ? (req.session.flash || []) : [];
  if (req.session) delete req.session.flash;
  next();
}

function csrf(req, res, next) {
  if (!req.session.csrf) req.session.csrf = U.token(24);
  res.locals.csrf = req.session.csrf;
  if (['POST', 'PUT', 'DELETE'].includes(req.method)) {
    const t = (req.body && req.body._csrf) || req.get('x-csrf-token');
    if (!t || t.length !== req.session.csrf.length || !crypto.timingSafeEqual(Buffer.from(t), Buffer.from(req.session.csrf))) {
      return res.status(403).render('erro', { titulo: 'Sessão expirada', mensagem: 'O formulário expirou. Volte, recarregue a página e tente novamente.' });
    }
  }
  next();
}

function carregarUsuario(req, res, next) {
  req.user = null;
  if (req.session && req.session.uid) {
    const u = get('SELECT * FROM usuarios WHERE id = ?', req.session.uid);
    if (u && u.status === 'aprovado') req.user = u;
    else delete req.session.uid;
  }
  if (req.user) {
    req.user.permissoes = permissoes.efetivas(req.user);
    req.user.perfilObj = permissoes.perfilDoUsuario(req.user);
  }
  res.locals.user = req.user;
  res.locals.menu = req.user ? permissoes.montarMenu(req.user, req.user.permissoes, req.path) : { grupos: [], abas: null };
  res.locals.multiFilial = filiais.ativas().length > 1;
  res.locals.pode = (chave) => !!(req.user && req.user.permissoes.has(chave));
  res.locals.U = U;
  res.locals.path = req.path;
  res.locals.empresa = config.getParam('empresa_nome');
  next();
}

function exigirLogin(req, res, next) {
  if (!req.user) {
    if (req.method === 'GET') req.session.voltar = req.originalUrl;
    return res.redirect('/login');
  }
  if (req.user.senha_temporaria) return res.redirect('/trocar-senha');
  next();
}

const exigirPerfil = (perfil) => (req, res, next) => {
  if (req.user.perfil !== perfil) return res.status(403).render('erro', { titulo: 'Acesso negado', mensagem: 'Você não tem permissão para acessar esta área.' });
  next();
};

const negar = (res) => res.status(403).render('erro', { titulo: 'Acesso negado', mensagem: 'Seu perfil não tem permissão para esta função. Se precisar dela, procure o administrador do RH.' });

/** Exige ao menos uma das permissões informadas. */
const exigirPermissao = (...chaves) => (req, res, next) => {
  if (chaves.some((k) => req.user.permissoes.has(k))) return next();
  negar(res);
};

/** Middleware de roteador: descobre a permissão pela rota (função mapa) e bloqueia se faltar. */
const permissaoPorRota = (mapa) => (req, res, next) => {
  const exigida = mapa(req.method, req.path);
  if (exigida === null) return next();
  const lista = Array.isArray(exigida) ? exigida : [exigida];
  if (lista.some((k) => req.user.permissoes.has(k))) return next();
  negar(res);
};

/** Limite simples de tentativas de login por IP+e-mail (proteção contra força bruta). */
const tentativas = new Map();
function limiteLogin(chave) {
  const agora = Date.now();
  const t = tentativas.get(chave) || { n: 0, desde: agora };
  if (agora - t.desde > 15 * 60 * 1000) { t.n = 0; t.desde = agora; }
  return {
    bloqueado: t.n >= 8,
    falhou() { t.n++; tentativas.set(chave, t); },
    limpar() { tentativas.delete(chave); },
  };
}

function seguranca(req, res, next) {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'same-origin',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-ancestors 'none'",
  });
  next();
}

/** Encerra todas as sessões abertas de um usuário (bloqueio, troca de senha por link). */
function encerrarSessoes(uid) {
  for (const s of all('SELECT sid, dados FROM sessoes')) {
    try { if (JSON.parse(s.dados).uid === uid) run('DELETE FROM sessoes WHERE sid = ?', s.sid); } catch (_) { /* sessão corrompida */ }
  }
}

module.exports = { encerrarSessoes, sessao, flash, csrf, carregarUsuario, exigirLogin, exigirPerfil, exigirPermissao, permissaoPorRota, limiteLogin, seguranca };
