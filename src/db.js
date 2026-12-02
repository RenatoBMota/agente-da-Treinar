'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'traininghub.db');
if (DB_PATH !== ':memory:') fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

db.exec(`
CREATE TABLE IF NOT EXISTS usuarios (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nome TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  setor TEXT, cargo TEXT, matricula TEXT, telefone TEXT,
  perfil TEXT NOT NULL DEFAULT 'comprador' CHECK (perfil IN ('rh','comprador')),
  status TEXT NOT NULL DEFAULT 'pendente' CHECK (status IN ('pendente','aprovado','recusado','bloqueado')),
  senha_hash TEXT,
  senha_temporaria INTEGER NOT NULL DEFAULT 0,
  justificativa TEXT,
  criado_em TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  aprovado_em TEXT, aprovado_por INTEGER,
  ultimo_acesso TEXT
);

CREATE TABLE IF NOT EXISTS tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  usuario_id INTEGER NOT NULL REFERENCES usuarios(id),
  tipo TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expira_em TEXT NOT NULL,
  usado_em TEXT,
  criado_em TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS fornecedores (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  razao_social TEXT NOT NULL,
  nome_fantasia TEXT,
  cnpj TEXT NOT NULL UNIQUE,
  marca TEXT,
  representante TEXT NOT NULL,
  treinador TEXT,
  telefone TEXT NOT NULL,
  email TEXT NOT NULL,
  criado_por INTEGER REFERENCES usuarios(id),
  criado_em TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  atualizado_em TEXT
);

CREATE TABLE IF NOT EXISTS fornecedores_historico (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  fornecedor_id INTEGER NOT NULL REFERENCES fornecedores(id),
  usuario_id INTEGER REFERENCES usuarios(id),
  antes TEXT, depois TEXT,
  em TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS feriados (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  data TEXT NOT NULL UNIQUE,
  descricao TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS filiais (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nome TEXT NOT NULL UNIQUE COLLATE NOCASE,
  cidade TEXT,
  endereco TEXT,
  ativa INTEGER NOT NULL DEFAULT 1,
  criado_em TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS janelas (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  data TEXT NOT NULL,
  turno TEXT NOT NULL CHECK (turno IN ('manha','tarde','noite')),
  hora_inicio TEXT NOT NULL,
  hora_fim TEXT NOT NULL,
  duracao_min INTEGER NOT NULL,
  intervalo_min INTEGER NOT NULL DEFAULT 0,
  qtd_turmas INTEGER NOT NULL DEFAULT 1,
  capacidade INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'disponivel' CHECK (status IN ('disponivel','bloqueado')),
  motivo_bloqueio TEXT,
  bloqueado_por INTEGER REFERENCES usuarios(id),
  bloqueado_em TEXT,
  lote TEXT,
  criado_por INTEGER REFERENCES usuarios(id),
  criado_em TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS ix_janelas_data ON janelas(data);

CREATE TABLE IF NOT EXISTS agendamentos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  protocolo TEXT NOT NULL UNIQUE,
  janela_id INTEGER NOT NULL REFERENCES janelas(id),
  fornecedor_id INTEGER NOT NULL REFERENCES fornecedores(id),
  comprador_id INTEGER NOT NULL REFERENCES usuarios(id),
  tema TEXT NOT NULL,
  categoria TEXT NOT NULL,
  descricao TEXT NOT NULL,
  objetivo TEXT NOT NULL,
  conteudo TEXT NOT NULL,
  produtos TEXT,
  marca TEXT,
  status TEXT NOT NULL DEFAULT 'agendado' CHECK (status IN
    ('agendado','confirmado','realizado','cancelado_fornecedor','cancelado_empresa','nao_compareceu','reagendado')),
  aceite_em TEXT,
  consulta_token TEXT NOT NULL UNIQUE,
  criado_em TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  atualizado_em TEXT,
  cancelado_em TEXT,
  cancelado_por INTEGER REFERENCES usuarios(id),
  motivo_cancelamento TEXT,
  cancelamento_situacao TEXT,
  reagendado_de INTEGER REFERENCES agendamentos(id),
  reagendado_para INTEGER REFERENCES agendamentos(id),
  participantes TEXT,
  treinador_realizado TEXT,
  observacoes TEXT,
  realizacao_por INTEGER REFERENCES usuarios(id),
  realizacao_em TEXT
);
-- Garante, no nível do banco, uma única reserva ativa por janela (protege contra acessos simultâneos)
CREATE UNIQUE INDEX IF NOT EXISTS ux_agendamento_janela_ativa ON agendamentos(janela_id)
  WHERE status IN ('agendado','confirmado','realizado','nao_compareceu');

CREATE TABLE IF NOT EXISTS informativo_versoes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  texto TEXT NOT NULL,
  criado_por INTEGER REFERENCES usuarios(id),
  criado_em TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS comprovantes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agendamento_id INTEGER NOT NULL REFERENCES agendamentos(id),
  versao INTEGER NOT NULL,
  snapshot TEXT NOT NULL,
  informativo_versao_id INTEGER REFERENCES informativo_versoes(id),
  motivo TEXT,
  gerado_por INTEGER REFERENCES usuarios(id),
  gerado_em TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  UNIQUE (agendamento_id, versao)
);

CREATE TABLE IF NOT EXISTS penalidades (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  fornecedor_id INTEGER NOT NULL REFERENCES fornecedores(id),
  cnpj TEXT NOT NULL,
  agendamento_id INTEGER REFERENCES agendamentos(id),
  motivo TEXT NOT NULL,
  inicio TEXT NOT NULL,
  fim TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ativa' CHECK (status IN ('ativa','encerrada','removida')),
  automatica INTEGER NOT NULL DEFAULT 1,
  criado_por INTEGER REFERENCES usuarios(id),
  criado_em TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  encerrada_em TEXT,
  encerrada_por INTEGER REFERENCES usuarios(id),
  justificativa_remocao TEXT
);
CREATE INDEX IF NOT EXISTS ix_penalidades_cnpj ON penalidades(cnpj);

CREATE TABLE IF NOT EXISTS emails (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  para TEXT NOT NULL,
  assunto TEXT NOT NULL,
  corpo TEXT NOT NULL,
  anexo_nome TEXT,
  anexo BLOB,
  status TEXT NOT NULL,
  erro TEXT,
  criado_em TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS lembretes_enviados (
  agendamento_id INTEGER NOT NULL REFERENCES agendamentos(id),
  chave TEXT NOT NULL,
  enviado_em TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  PRIMARY KEY (agendamento_id, chave)
);

CREATE TABLE IF NOT EXISTS parametros (
  chave TEXT PRIMARY KEY,
  valor TEXT
);

CREATE TABLE IF NOT EXISTS auditoria (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  usuario_id INTEGER REFERENCES usuarios(id),
  acao TEXT NOT NULL,
  entidade TEXT,
  entidade_id INTEGER,
  detalhes TEXT,
  ip TEXT,
  em TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS ix_auditoria_em ON auditoria(em);

CREATE TABLE IF NOT EXISTS perfis (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nome TEXT NOT NULL UNIQUE COLLATE NOCASE,
  descricao TEXT,
  area TEXT NOT NULL CHECK (area IN ('rh','comprador')),
  sistema TEXT UNIQUE,
  criado_em TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS perfil_permissoes (
  perfil_id INTEGER NOT NULL REFERENCES perfis(id) ON DELETE CASCADE,
  permissao TEXT NOT NULL,
  PRIMARY KEY (perfil_id, permissao)
);

CREATE TABLE IF NOT EXISTS usuario_permissoes (
  usuario_id INTEGER NOT NULL REFERENCES usuarios(id),
  permissao TEXT NOT NULL,
  concedida INTEGER NOT NULL CHECK (concedida IN (0,1)),
  PRIMARY KEY (usuario_id, permissao)
);

-- Filiais que o usuário pode acessar. Sem nenhuma linha = todas as filiais.
CREATE TABLE IF NOT EXISTS usuario_filiais (
  usuario_id INTEGER NOT NULL REFERENCES usuarios(id),
  filial_id INTEGER NOT NULL REFERENCES filiais(id),
  PRIMARY KEY (usuario_id, filial_id)
);

CREATE TABLE IF NOT EXISTS sessoes (
  sid TEXT PRIMARY KEY,
  dados TEXT NOT NULL,
  expira INTEGER NOT NULL
);
`);

// Migrações de bancos criados por versões anteriores
const colunas = (t) => db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
if (!colunas('usuarios').includes('perfil_id')) db.exec('ALTER TABLE usuarios ADD COLUMN perfil_id INTEGER REFERENCES perfis(id)');
if (!colunas('agendamentos').includes('turmas_escolhidas')) db.exec('ALTER TABLE agendamentos ADD COLUMN turmas_escolhidas INTEGER');
if (!colunas('janelas').includes('filial_id')) db.exec('ALTER TABLE janelas ADD COLUMN filial_id INTEGER REFERENCES filiais(id)');
// Toda instalação tem ao menos uma filial; janelas antigas passam a pertencer a ela
if (!db.prepare('SELECT 1 FROM filiais LIMIT 1').get()) db.exec("INSERT INTO filiais (nome) VALUES ('Matriz')");
db.exec('UPDATE janelas SET filial_id = (SELECT MIN(id) FROM filiais) WHERE filial_id IS NULL');
db.exec('CREATE INDEX IF NOT EXISTS ix_janelas_filial_data ON janelas(filial_id, data)');

/** Executa fn dentro de uma transação IMMEDIATE (trava de escrita), com rollback em caso de erro. */
function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (_) { /* já revertida */ }
    throw e;
  }
}

const all = (sql, ...p) => db.prepare(sql).all(...p);
const get = (sql, ...p) => db.prepare(sql).get(...p);
const run = (sql, ...p) => db.prepare(sql).run(...p);

module.exports = { db, tx, all, get, run, DB_PATH };
