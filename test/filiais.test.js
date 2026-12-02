'use strict';
process.env.DB_PATH = ':memory:';
process.env.TZ = 'America/Sao_Paulo';

const test = require('node:test');
const assert = require('node:assert/strict');
const { run, get } = require('../src/db');
const U = require('../src/util');
const agenda = require('../src/services/agenda');
const ags = require('../src/services/agendamentos');
const comprovante = require('../src/services/comprovante');
const filiais = require('../src/services/filiais');

const matriz = get('SELECT * FROM filiais').id;
const centro = Number(run("INSERT INTO filiais (nome, cidade, endereco) VALUES ('Centro', 'Campinas/SP', 'Av. Brasil, 100')").lastInsertRowid);
const usuario = (email) => get('SELECT * FROM usuarios WHERE id = ?', Number(run("INSERT INTO usuarios (nome, email, perfil, status) VALUES ('X', ?, 'comprador', 'aprovado')", email).lastInsertRowid));

test('instalação nova já tem a filial padrão', () => {
  assert.equal(get('SELECT nome FROM filiais WHERE id = ?', matriz).nome, 'Matriz');
});

test('mesmo horário em filiais diferentes não é conflito; na mesma filial é', () => {
  const data = U.addDays(U.isoDate(), 20);
  const { erros, p } = agenda.normalizarParametros({
    filiais: [String(matriz), String(centro)], modo: 'unica', data, turno: 'tarde', hora_inicio: '15:30', duracao: '60', intervalo: '10', qtd_turmas: '2', capacidade: '15',
  });
  assert.deepEqual(erros, []);
  const itens = agenda.previa(p);
  assert.equal(itens.length, 2);
  assert.ok(itens.every((i) => i.situacao === 'ok'));
  assert.equal(agenda.criar(p, null).ids.length, 2);
  assert.ok(agenda.previa(p).every((i) => i.situacao === 'conflito'));
});

test('usuário só cria janelas nas filiais permitidas', () => {
  const { erros } = agenda.normalizarParametros({ filiais: [String(centro)], modo: 'unica', data: U.addDays(U.isoDate(), 21), turno: 'tarde', hora_inicio: '09:00', duracao: '60', qtd_turmas: '1', capacidade: '10' }, [matriz]);
  assert.ok(erros.includes('Selecione ao menos uma filial.'));
});

test('acesso por filial e filtro do calendário', () => {
  const todas = usuario('todas@x.com');
  const so = usuario('so@x.com');
  filiais.definirDoUsuario(so.id, [centro]);
  assert.equal(filiais.doUsuario(todas).length, 2);
  assert.deepEqual(filiais.doUsuario(so).map((f) => f.id), [centro]);
  assert.ok(!filiais.podeAcessar(so, matriz));
  assert.ok(filiais.filtro(todas, '').multi);
  assert.ok(!filiais.filtro(so, '').multi);
  const d = U.parseDate(U.addDays(U.isoDate(), 20));
  const cal = agenda.calendarioMes(d.getFullYear(), d.getMonth() + 1, { perfil: 'rh', filialIds: [centro] });
  const js = cal.semanas.flat().filter(Boolean).flatMap((x) => x.janelas);
  assert.ok(js.length >= 1 && js.every((j) => j.filial_id === centro && j.filial_nome === 'Centro'));
});

test('comprovante traz a filial e o informativo aceita {FILIAL}', () => {
  const j = get("SELECT id FROM janelas WHERE filial_id = ? LIMIT 1", centro).id;
  const comp = usuario('comp@x.com');
  const f = Number(run("INSERT INTO fornecedores (razao_social, nome_fantasia, cnpj, representante, telefone, email) VALUES ('Forn SA', 'Forn', '11444777000161', 'R', '1', 'f@x.com')").lastInsertRowid);
  const id = ags.criar({ compradorId: comp.id, fornecedorId: f, janelaId: j, dados: { tema: 't', categoria: require('../src/services/config').categorias()[0], descricao: 'd', objetivo: 'o', conteudo: 'c' } });
  const snap = JSON.parse(comprovante.versao(id).snapshot);
  assert.equal(snap.filial.nome, 'Centro');
  assert.match(snap.filial.endereco, /Av\. Brasil/);
  assert.equal(comprovante.renderInformativo('Local: {FILIAL} – {ENDERECO_FILIAL}', ags.buscar(id)), 'Local: Centro – Av. Brasil, 100 – Campinas/SP');
  assert.equal(ags.listar({ filialIds: [matriz] }).length, 0);
  assert.equal(ags.listar({ filialIds: [centro] })[0].filial_nome, 'Centro');
});
