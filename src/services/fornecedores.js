'use strict';
const { all, get, run, tx } = require('../db');
const U = require('../util');

const CAMPOS = ['razao_social', 'nome_fantasia', 'cnpj', 'marca', 'representante', 'treinador', 'telefone', 'email'];

function normalizar(body) {
  const d = {};
  for (const c of CAMPOS) d[c] = String(body[c] || '').trim();
  d.cnpj = U.soDigitos(d.cnpj);
  d.email = d.email.toLowerCase();
  return d;
}

function validar(d, ignorarId = 0) {
  const erros = [];
  if (!d.razao_social) erros.push('Informe a razão social.');
  if (!U.cnpjValido(d.cnpj)) erros.push('CNPJ inválido.');
  else {
    const dup = get('SELECT id, razao_social FROM fornecedores WHERE cnpj = ? AND id <> ?', d.cnpj, ignorarId);
    if (dup) erros.push(`Este CNPJ já está cadastrado (${dup.razao_social}). Selecione o fornecedor existente.`);
  }
  if (!d.representante) erros.push('Informe o nome do representante.');
  if (!d.telefone) erros.push('Informe o telefone.');
  if (!U.emailValido(d.email)) erros.push('Informe um e-mail válido.');
  return { erros, duplicado: erros.some((e) => e.startsWith('Este CNPJ')) ? get('SELECT * FROM fornecedores WHERE cnpj = ?', d.cnpj) : null };
}

function criar(d, usuarioId) {
  const r = run(
    `INSERT INTO fornecedores (razao_social, nome_fantasia, cnpj, marca, representante, treinador, telefone, email, criado_por)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    d.razao_social, d.nome_fantasia || null, d.cnpj, d.marca || null, d.representante, d.treinador || null, d.telefone, d.email, usuarioId,
  );
  return Number(r.lastInsertRowid);
}

/** Atualiza mantendo histórico (antes/depois) de cada alteração. */
function atualizar(id, d, usuarioId) {
  return tx(() => {
    const antes = get('SELECT * FROM fornecedores WHERE id = ?', id);
    const mudou = CAMPOS.filter((c) => (antes[c] || '') !== (d[c] || ''));
    if (!mudou.length) return [];
    run(
      `UPDATE fornecedores SET razao_social = ?, nome_fantasia = ?, cnpj = ?, marca = ?, representante = ?, treinador = ?, telefone = ?, email = ?,
              atualizado_em = datetime('now','localtime') WHERE id = ?`,
      d.razao_social, d.nome_fantasia || null, d.cnpj, d.marca || null, d.representante, d.treinador || null, d.telefone, d.email, id,
    );
    run(
      'INSERT INTO fornecedores_historico (fornecedor_id, usuario_id, antes, depois) VALUES (?, ?, ?, ?)',
      id, usuarioId, JSON.stringify(Object.fromEntries(mudou.map((c) => [c, antes[c]]))), JSON.stringify(Object.fromEntries(mudou.map((c) => [c, d[c]]))),
    );
    return mudou;
  });
}

function buscar(q) {
  const termo = String(q || '').trim();
  const dig = U.soDigitos(termo);
  if (!termo) return all('SELECT * FROM fornecedores ORDER BY razao_social LIMIT 200');
  return all(
    `SELECT * FROM fornecedores WHERE razao_social LIKE ? OR nome_fantasia LIKE ? OR marca LIKE ? ${dig ? 'OR cnpj LIKE ?' : ''}
      ORDER BY razao_social LIMIT 200`,
    `%${termo}%`, `%${termo}%`, `%${termo}%`, ...(dig ? [`%${dig}%`] : []),
  );
}

function historico(id) {
  return all(
    `SELECT h.*, u.nome AS usuario_nome FROM fornecedores_historico h LEFT JOIN usuarios u ON u.id = h.usuario_id
      WHERE h.fornecedor_id = ? ORDER BY h.em DESC`, id,
  ).map((h) => ({ ...h, antes: JSON.parse(h.antes || '{}'), depois: JSON.parse(h.depois || '{}') }));
}

const ROTULOS = {
  razao_social: 'Razão social', nome_fantasia: 'Nome fantasia', cnpj: 'CNPJ', marca: 'Marca representada',
  representante: 'Representante', treinador: 'Treinador', telefone: 'Telefone', email: 'E-mail',
};

module.exports = { CAMPOS, ROTULOS, normalizar, validar, criar, atualizar, buscar, historico, obter: (id) => get('SELECT * FROM fornecedores WHERE id = ?', id) };
