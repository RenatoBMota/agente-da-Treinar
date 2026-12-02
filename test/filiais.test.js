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

test('cada filial recebe apenas um fornecedor por dia; o reagendamento no mesmo dia continua permitido', () => {
  const data = U.addDays(U.isoDate(), 30);
  const j = (filial, hora) => Number(run(`INSERT INTO janelas (filial_id, data, turno, hora_inicio, hora_fim, duracao_min, intervalo_min, qtd_turmas, capacidade)
    VALUES (?, ?, 'manha', ?, ?, 60, 10, 2, 15)`, filial, data, hora, U.horaFim(hora, 60, 10, 2)).lastInsertRowid);
  const manha = j(matriz, '08:00');
  const tarde = j(matriz, '15:30');
  const outraFilial = j(centro, '08:00');
  const forn = (cnpj) => Number(run("INSERT INTO fornecedores (razao_social, cnpj, representante, telefone, email) VALUES ('F', ?, 'R', '1', 'f@x.com')", cnpj).lastInsertRowid);
  const comp = usuario('dia@x.com');
  const dados = { tema: 'T', categoria: require('../src/services/config').categorias()[0], descricao: 'd', objetivo: 'o', conteudo: 'c' };
  const a1 = ags.criar({ compradorId: comp.id, fornecedorId: forn('06990590000123'), janelaId: manha, dados, turmas: 1 });
  // mesma filial, mesmo dia, outro horário: bloqueado
  assert.throws(() => ags.criar({ compradorId: comp.id, fornecedorId: forn('11222333000181'), janelaId: tarde, dados }), /apenas um fornecedor por dia/);
  assert.equal(agenda.reservavel(agenda.janelaComAgendamento(tarde)), false);
  assert.equal(agenda.janelasDisponiveisNoDia(data, [matriz]).length, 0);
  // outra filial no mesmo dia: liberado
  ags.criar({ compradorId: comp.id, fornecedorId: forn('45997418000153'), janelaId: outraFilial, dados });
  // calendário mostra a outra janela como indisponível
  const [ano, mes] = data.split('-').map(Number);
  const dia = agenda.calendarioMes(ano, mes, { perfil: 'rh', filialIds: [matriz] }).semanas.flat().find((d) => d && d.data === data);
  assert.deepEqual(dia.janelas.map((x) => x.situacao).sort(), ['agendado', 'dia_ocupado']);
  // o próprio fornecedor pode mudar de horário no mesmo dia (reagendamento)
  const { novoId } = ags.reagendar({ agendamentoId: a1, usuario: { ...comp, perfil: 'rh' }, novaJanelaId: tarde });
  assert.equal(ags.buscar(novoId).qtd_turmas, 1);
});

test('turmas escolhidas: o agendamento usa só as turmas escolhidas, limitado ao que a janela oferece', () => {
  const data = U.addDays(U.isoDate(), 31);
  const jan = Number(run(`INSERT INTO janelas (filial_id, data, turno, hora_inicio, hora_fim, duracao_min, intervalo_min, qtd_turmas, capacidade)
    VALUES (?, ?, 'tarde', '15:30', '17:40', 60, 10, 2, 15)`, centro, data).lastInsertRowid);
  const comp = usuario('turmas@x.com');
  const dados = { tema: 'T', categoria: require('../src/services/config').categorias()[0], descricao: 'd', objetivo: 'o', conteudo: 'c' };
  const f = Number(run("INSERT INTO fornecedores (razao_social, cnpj, representante, telefone, email) VALUES ('G', '33000167000101', 'R', '1', 'g@x.com')").lastInsertRowid);
  const id = ags.criar({ compradorId: comp.id, fornecedorId: f, janelaId: jan, dados, turmas: 1 });
  const ag = ags.buscar(id);
  assert.equal(ag.qtd_turmas, 1);
  assert.equal(ag.janela_turmas, 2);
  assert.equal(ag.hora_fim, '16:30');
  assert.equal(U.turmasDaJanela(ag).length, 1);
  assert.equal(JSON.parse(comprovante.versao(id).snapshot).turmas.length, 1);
  assert.equal(ags.listar({ fornecedorId: f })[0].hora_fim, '16:30');
  // valor inválido vira o total da janela
  const jan2 = Number(run(`INSERT INTO janelas (filial_id, data, turno, hora_inicio, hora_fim, duracao_min, intervalo_min, qtd_turmas, capacidade)
    VALUES (?, ?, 'tarde', '15:30', '17:40', 60, 10, 2, 15)`, centro, U.addDays(data, 1)).lastInsertRowid);
  assert.equal(ags.buscar(ags.criar({ compradorId: comp.id, fornecedorId: f, janelaId: jan2, dados, turmas: 9 })).qtd_turmas, 2);
});
