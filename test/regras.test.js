'use strict';
// Testes das regras de negócio com banco em memória.
process.env.DB_PATH = ':memory:';
process.env.TZ = 'America/Sao_Paulo';

const test = require('node:test');
const assert = require('node:assert/strict');
const { run, get } = require('../src/db');
const U = require('../src/util');
const config = require('../src/services/config');
const agenda = require('../src/services/agenda');
const ags = require('../src/services/agendamentos');
const penalidades = require('../src/services/penalidades');
const comprovante = require('../src/services/comprovante');
const tarefas = require('../src/services/tarefas');

const comprador = { id: Number(run("INSERT INTO usuarios (nome, email, perfil, status) VALUES ('Ana', 'ana@x.com', 'comprador', 'aprovado')").lastInsertRowid), perfil: 'comprador' };
const comprador2 = { id: Number(run("INSERT INTO usuarios (nome, email, perfil, status) VALUES ('Bia', 'bia@x.com', 'comprador', 'aprovado')").lastInsertRowid), perfil: 'comprador' };
const rh = { id: Number(run("INSERT INTO usuarios (nome, email, perfil, status) VALUES ('RH', 'rh@x.com', 'rh', 'aprovado')").lastInsertRowid), perfil: 'rh' };
let seqCnpj = 0;
/** Gera um CNPJ válido e único a partir de uma sequência. */
function cnpjSeq(n) {
  const base = String(10000000 + n).padStart(8, '0') + '0001';
  const dv = (b) => {
    const pesos = b.length === 12 ? [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2] : [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
    const r = pesos.reduce((a, p, i) => a + Number(b[i]) * p, 0) % 11;
    return r < 2 ? 0 : 11 - r;
  };
  const d1 = dv(base);
  return base + d1 + dv(base + d1);
}
function novoFornecedor() {
  seqCnpj++;
  return Number(run("INSERT INTO fornecedores (razao_social, cnpj, representante, telefone, email) VALUES (?, ?, 'Rep', '1', 'f@x.com')",
    `Fornecedor ${seqCnpj}`, cnpjSeq(seqCnpj)).lastInsertRowid);
}
/** Cria uma janela que começa daqui a `horas` horas. */
function janelaEm(horas) {
  const d = new Date(Date.now() + horas * 3600000);
  const hora = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const p = { modo: 'unica', data: U.isoDate(d), turno: 'tarde', hora_inicio: hora, duracao: 30, intervalo: 0, qtd_turmas: 1, capacidade: 15, status: 'disponivel', pular_feriados: true };
  p.hora_fim = U.horaFim(p.hora_inicio, p.duracao, p.intervalo, p.qtd_turmas);
  // força criação mesmo com sobreposição de testes anteriores; cada janela numa filial própria,
  // para que a regra "1 fornecedor por dia e filial" não misture os testes
  const filial = Number(run('INSERT INTO filiais (nome) VALUES (?)', `Teste ${Math.random()}`).lastInsertRowid);
  return Number(run(`INSERT INTO janelas (filial_id, data, turno, hora_inicio, hora_fim, duracao_min, intervalo_min, qtd_turmas, capacidade) VALUES (?, ?, 'tarde', ?, ?, 30, 0, 1, 15)`,
    filial, p.data, p.hora_inicio, p.hora_fim).lastInsertRowid);
}
const dados = { tema: 'Tema', categoria: 'Outros', descricao: 'd', objetivo: 'o', conteudo: 'c' };

test('utilitários: CNPJ, datas e turmas', () => {
  assert.equal(U.cnpjValido(cnpjSeq(7)), true);
  assert.equal(U.cnpjValido('11.222.333/0001-81'), true);
  assert.equal(U.cnpjValido('11.222.333/0001-82'), false);
  assert.equal(U.cnpjValido('00000000000000'), false);
  assert.equal(U.addMonths('2027-07-08', 3), '2027-10-08'); // exemplo da especificação
  assert.equal(U.addMonths('2027-11-30', 3), '2028-02-29');
  const t = U.turmasDaJanela({ hora_inicio: '15:30', duracao_min: 60, intervalo_min: 10, qtd_turmas: 2 });
  assert.deepEqual(t.map((x) => `${x.inicio}-${x.fim}`), ['15:30-16:30', '16:40-17:40']);
  assert.equal(U.horaFim('15:30', 60, 10, 2), '17:40');
});

test('cadastro recorrente: gera prévia respeitando feriados, conflitos e datas passadas', () => {
  const base = U.addDays(U.isoDate(), 30);
  run("INSERT INTO feriados (data, descricao) VALUES (?, 'Feriado teste')", U.addDays(base, 7));
  const { erros, p } = agenda.normalizarParametros({
    filiais: ['1'],
    modo: 'recorrente', data_inicio: base, data_fim: U.addDays(base, 20), dias: [String(U.parseDate(base).getDay())],
    turno: 'tarde', hora_inicio: '15:30', duracao: '60', intervalo: '10', qtd_turmas: '2', capacidade: '15',
  });
  assert.deepEqual(erros, []);
  const itens = agenda.previa(p);
  assert.equal(itens.length, 3);
  assert.equal(itens[1].situacao, 'feriado');
  const { ids } = agenda.criar(p, rh.id);
  assert.equal(ids.length, 2);
  // Repetir gera conflito em todas as datas
  assert.ok(agenda.previa(p).every((i) => i.situacao !== 'ok'));
});

test('agendamento: uma reserva por janela, mesmo com tentativa simultânea', () => {
  const j = janelaEm(24 * 10);
  const f1 = novoFornecedor();
  const f2 = novoFornecedor();
  const id = ags.criar({ compradorId: comprador.id, fornecedorId: f1, janelaId: j, dados });
  assert.match(ags.buscar(id).protocolo, /^TH-\d{4}-\d{5}$/);
  assert.equal(comprovante.versoes(id).length, 1);
  assert.throws(() => ags.criar({ compradorId: comprador2.id, fornecedorId: f2, janelaId: j, dados }), /não está mais disponível/);
  // Mesmo burlando a validação, o índice único do banco impede a segunda reserva ativa
  assert.throws(() => run("INSERT INTO agendamentos (protocolo, janela_id, fornecedor_id, comprador_id, tema, categoria, descricao, objetivo, conteudo, consulta_token) VALUES ('X', ?, ?, ?, 't', 'c', 'd', 'o', 'c', 'tk')", j, f2, comprador2.id), /UNIQUE/);
});

test('agendamento: não permite janela bloqueada nem já iniciada', () => {
  const f = novoFornecedor();
  const j1 = janelaEm(24 * 5);
  run("UPDATE janelas SET status = 'bloqueado' WHERE id = ?", j1);
  assert.throws(() => ags.criar({ compradorId: comprador.id, fornecedorId: f, janelaId: j1, dados }), /não está mais disponível/);
  const j2 = janelaEm(-1);
  assert.throws(() => ags.criar({ compradorId: comprador.id, fornecedorId: f, janelaId: j2, dados }), /não está mais disponível/);
});

test('cancelamento com 48h+ de antecedência: sem penalidade e janela liberada', () => {
  const f = novoFornecedor();
  const j = janelaEm(24 * 5);
  const id = ags.criar({ compradorId: comprador.id, fornecedorId: f, janelaId: j, dados });
  const r = ags.cancelarPeloComprador({ agendamentoId: id, comprador, motivo: 'imprevisto' });
  assert.equal(r.situacao, 'no_prazo');
  assert.equal(r.penalidade, null);
  assert.equal(ags.buscar(id).status, 'cancelado_fornecedor');
  assert.ok(agenda.reservavel(agenda.janelaComAgendamento(j)));
  assert.equal(comprovante.versoes(id).length, 2); // nova versão do comprovante registra o cancelamento
});

test('cancelamento no dia: penalidade de 3 meses no CNPJ, válida para qualquer comprador', (t) => {
  const agora = new Date();
  if (agora.getHours() >= 23) return t.skip('sem tempo restante no dia para simular o cenário');
  const f = novoFornecedor();
  const j = janelaEm(0.5);
  const id = ags.criar({ compradorId: comprador.id, fornecedorId: f, janelaId: j, dados });
  const r = ags.cancelarPeloComprador({ agendamentoId: id, comprador, motivo: 'fornecedor desistiu' });
  assert.equal(r.situacao, 'no_dia');
  assert.ok(r.penalidade);
  assert.equal(r.penalidade.fim, U.addMonths(U.isoDate(), config.getInt('penalidade_meses')));
  // Outro comprador não consegue contornar a penalidade
  const j2 = janelaEm(24 * 20);
  assert.throws(() => ags.criar({ compradorId: comprador2.id, fornecedorId: f, janelaId: j2, dados }), /penalizado até/);
});

test('cancelamento entre 48h e o dia: fica para análise do RH (ou automático, se configurado)', () => {
  const f = novoFornecedor();
  // amanhã, mesmo horário (> 0h e < 48h, outra data)
  const j = janelaEm(30);
  const id = ags.criar({ compradorId: comprador.id, fornecedorId: f, janelaId: j, dados });
  const ag = ags.buscar(id);
  if (ag.data === U.isoDate()) return; // proteção para execuções muito perto da meia-noite
  const r = ags.cancelarPeloComprador({ agendamentoId: id, comprador, motivo: 'x' });
  assert.equal(r.situacao, 'fora_do_prazo');
  assert.equal(r.penalidade, null);
  assert.equal(ags.listar({ pendenteAnalise: true }).some((a) => a.id === id), true);
});

test('reagendamento: respeita prazo mínimo e gera novo protocolo', () => {
  const f = novoFornecedor();
  const j1 = janelaEm(24 * 6);
  const j2 = janelaEm(24 * 9);
  const id = ags.criar({ compradorId: comprador.id, fornecedorId: f, janelaId: j1, dados });
  const { novoId } = ags.reagendar({ agendamentoId: id, usuario: comprador, novaJanelaId: j2 });
  assert.equal(ags.buscar(id).status, 'reagendado');
  assert.equal(ags.buscar(novoId).reagendado_de, id);
  assert.notEqual(ags.buscar(novoId).protocolo, ags.buscar(id).protocolo);
  assert.ok(agenda.reservavel(agenda.janelaComAgendamento(j1)));
  // Dentro de 48h o comprador não pode reagendar
  const j3 = janelaEm(20);
  const j4 = janelaEm(24 * 12);
  const id2 = ags.criar({ compradorId: comprador.id, fornecedorId: novoFornecedor(), janelaId: j3, dados });
  assert.throws(() => ags.reagendar({ agendamentoId: id2, usuario: comprador, novaJanelaId: j4 }), /antecedência/);
  // Comprador não reagenda agendamento de outro
  assert.throws(() => ags.reagendar({ agendamentoId: novoId, usuario: comprador2, novaJanelaId: j4 }), /não encontrado/);
});

test('penalidade é liberada automaticamente ao fim do prazo', () => {
  const fid = Number(run("INSERT INTO fornecedores (razao_social, cnpj, representante, telefone, email) VALUES ('Venc', '19131243000197', 'r', '1', 'v@x.com')").lastInsertRowid);
  run("INSERT INTO penalidades (fornecedor_id, cnpj, motivo, inicio, fim) VALUES (?, '19131243000197', 'teste', ?, ?)", fid, U.addDays(U.isoDate(), -100), U.isoDate());
  assert.equal(penalidades.ativaPorCnpj('19131243000197'), undefined);
  const encerradas = penalidades.encerrarVencidas();
  assert.ok(encerradas.some((p) => p.cnpj === '19131243000197'));
  assert.equal(get("SELECT status FROM penalidades WHERE cnpj = '19131243000197'").status, 'encerrada');
});

test('comprovante: informativo usa os horários efetivos e preserva a versão', async () => {
  const f = novoFornecedor();
  const j = Number(run(`INSERT INTO janelas (filial_id, data, turno, hora_inicio, hora_fim, duracao_min, intervalo_min, qtd_turmas, capacidade) VALUES (1, ?, 'tarde', '14:00', '16:10', 60, 10, 2, 12)`,
    U.addDays(U.isoDate(), 40)).lastInsertRowid);
  const id = ags.criar({ compradorId: comprador.id, fornecedorId: f, janelaId: j, dados });
  const snap = JSON.parse(comprovante.versao(id).snapshot);
  assert.match(snap.informativo, /duas \(2\) turma\(s\), sendo a 1ª turma às 14h00 até 15h00 e a 2ª turma às 15h10 até 16h10/);
  const v1 = comprovante.versao(id).informativo_versao_id;
  run("INSERT INTO informativo_versoes (texto) VALUES ('Novo texto do informativo {LISTA_TURMAS}')");
  comprovante.emitir(id, { motivo: 'teste' });
  assert.equal(comprovante.versao(id, 1).informativo_versao_id, v1);
  assert.notEqual(comprovante.versao(id, 2).informativo_versao_id, v1);
  const pdf = await comprovante.gerarPdf(comprovante.versao(id));
  assert.equal(pdf.subarray(0, 4).toString(), '%PDF');
});

test('lembretes: envia apenas o menor prazo atingido e não repete', async () => {
  const f = novoFornecedor();
  const j = janelaEm(23); // dentro de 24h
  const id = ags.criar({ compradorId: comprador.id, fornecedorId: f, janelaId: j, dados });
  // simula reserva feita há 10 dias
  run("UPDATE agendamentos SET criado_em = datetime('now','localtime','-10 days') WHERE id = ?", id);
  await tarefas.processarLembretes();
  const enviados = get("SELECT COUNT(*) AS n FROM emails WHERE assunto LIKE 'Lembrete%' AND assunto LIKE ?", `%${ags.buscar(id).protocolo}`).n;
  assert.ok(enviados >= 1);
  await tarefas.processarLembretes();
  const depois = get("SELECT COUNT(*) AS n FROM emails WHERE assunto LIKE 'Lembrete%' AND assunto LIKE ?", `%${ags.buscar(id).protocolo}`).n;
  assert.equal(depois, enviados);
  assert.equal(get('SELECT COUNT(*) AS n FROM lembretes_enviados WHERE agendamento_id = ?', id).n, 4);
});
