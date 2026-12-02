'use strict';
process.env.DB_PATH = ':memory:';
process.env.TZ = 'America/Sao_Paulo';

const test = require('node:test');
const assert = require('node:assert/strict');
const { run, get } = require('../src/db');
const P = require('../src/services/permissoes');

const novoUsuario = (email, perfil, perfilId) => get('SELECT * FROM usuarios WHERE id = ?', Number(run(
  "INSERT INTO usuarios (nome, email, perfil, perfil_id, status) VALUES ('X', ?, ?, ?, 'aprovado')", email, perfil, perfilId ?? null,
).lastInsertRowid));

test('perfis base: administrador tem tudo do RH; comprador tem as funções do comprador', () => {
  const adm = novoUsuario('adm@x.com', 'rh');
  const comp = novoUsuario('comp@x.com', 'comprador');
  assert.deepEqual([...P.efetivas(adm)].sort(), P.chavesDaArea('rh').sort());
  assert.deepEqual([...P.efetivas(comp)].sort(), P.chavesDaArea('comprador').sort());
  assert.ok(!P.efetivas(comp).has('rh.dashboard'));
});

test('perfil personalizado e exceções individuais (conceder / retirar)', () => {
  const pid = Number(run("INSERT INTO perfis (nome, area) VALUES ('RH – Consulta', 'rh')").lastInsertRowid);
  run("INSERT INTO perfil_permissoes (perfil_id, permissao) VALUES (?, 'rh.dashboard'), (?, 'rh.relatorios')", pid, pid);
  const u = novoUsuario('consulta@x.com', 'rh', pid);
  assert.deepEqual([...P.efetivas(u)].sort(), ['rh.dashboard', 'rh.relatorios']);
  run("INSERT INTO usuario_permissoes (usuario_id, permissao, concedida) VALUES (?, 'rh.auditoria', 1), (?, 'rh.relatorios', 0)", u.id, u.id);
  // permissão de outra área é ignorada mesmo se concedida
  run("INSERT INTO usuario_permissoes (usuario_id, permissao, concedida) VALUES (?, 'app.agendar', 1)", u.id);
  assert.deepEqual([...P.efetivas(u)].sort(), ['rh.auditoria', 'rh.dashboard']);
  assert.equal(P.primeiraPagina(u, P.efetivas(u)), '/rh');
});

test('não deixa o sistema sem ninguém que gerencie permissões', () => {
  run("UPDATE usuarios SET status = 'bloqueado' WHERE perfil = 'rh'");
  const unico = novoUsuario('unico@x.com', 'rh');
  assert.equal(P.gestoresAtivos(), 1);
  assert.throws(() => P.protegido(() => run("INSERT INTO usuario_permissoes (usuario_id, permissao, concedida) VALUES (?, 'rh.permissoes', 0)", unico.id)), P.PermissaoError);
  assert.equal(get('SELECT COUNT(*) n FROM usuario_permissoes WHERE usuario_id = ?', unico.id).n, 0, 'a transação foi desfeita');
  assert.throws(() => P.protegido(() => run("UPDATE usuarios SET status = 'bloqueado' WHERE id = ?", unico.id)), P.PermissaoError);
  assert.equal(get('SELECT status FROM usuarios WHERE id = ?', unico.id).status, 'aprovado');
});
