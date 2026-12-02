'use strict';
const { all, get, run, tx } = require('../db');

const ativas = () => all('SELECT * FROM filiais WHERE ativa = 1 ORDER BY nome');
const todas = () => all(`SELECT f.*, (SELECT COUNT(*) FROM janelas j WHERE j.filial_id = f.id) AS janelas,
  (SELECT COUNT(*) FROM usuario_filiais uf WHERE uf.filial_id = f.id) AS usuarios FROM filiais f ORDER BY f.ativa DESC, f.nome`);
const obter = (id) => get('SELECT * FROM filiais WHERE id = ?', id);

/** Ids das filiais marcadas para o usuário (vazio = acesso a todas). */
const marcadas = (uid) => all('SELECT filial_id FROM usuario_filiais WHERE usuario_id = ?', uid).map((r) => r.filial_id);

/** Filiais ativas que o usuário pode acessar. */
function doUsuario(u) {
  const ids = marcadas(u.id);
  const lista = ativas();
  return ids.length ? lista.filter((f) => ids.includes(f.id)) : lista;
}

/** Acesso a uma filial específica (inclui filiais inativas, para consultar o histórico). */
function podeAcessar(u, filialId) {
  const ids = marcadas(u.id);
  return !ids.length || ids.includes(filialId);
}

/**
 * Filtro de filial vindo da query (?filial=ID). Retorna { filiais, selecionada, ids }:
 * as filiais do usuário, a escolhida (ou null = todas) e os ids a consultar.
 */
function filtro(u, valor) {
  const filiais = doUsuario(u);
  const sel = filiais.find((f) => f.id === parseInt(valor, 10)) || null;
  const ids = sel ? [sel.id] : filiais.map((f) => f.id);
  // escopo: filtro para as consultas (null = sem restrição, inclui o histórico de filiais desativadas)
  const escopo = sel || marcadas(u.id).length ? ids : null;
  return { filiais, selecionada: sel, ids, escopo, multi: filiais.length > 1 && !sel, valor: sel ? sel.id : '' };
}

/** Trecho SQL "coluna IN (...)" para os ids informados (lista vazia não retorna nada). */
const sqlIn = (coluna, ids) => (ids.length ? `${coluna} IN (${ids.map(Number).join(',')})` : '1 = 0');

function definirDoUsuario(uid, ids) {
  tx(() => {
    run('DELETE FROM usuario_filiais WHERE usuario_id = ?', uid);
    for (const id of ids) run('INSERT INTO usuario_filiais (usuario_id, filial_id) VALUES (?, ?)', uid, id);
  });
}

module.exports = { ativas, todas, obter, marcadas, doUsuario, podeAcessar, filtro, sqlIn, definirDoUsuario };
