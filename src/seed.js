'use strict';
process.env.TZ = process.env.TZ || 'America/Sao_Paulo';
const bcrypt = require('bcryptjs');
const { get, run } = require('./db');
const U = require('./util');
const config = require('./services/config');
const permissoes = require('./services/permissoes');

/**
 * Garante um usuário RH inicial. A senha vem de ADMIN_PASSWORD (ou da senha temporária padrão)
 * e precisa ser trocada no primeiro acesso.
 */
function garantirAdmin() {
  config.informativoAtual();
  if (get("SELECT 1 FROM usuarios WHERE perfil = 'rh'")) return;
  const emailAdmin = (process.env.ADMIN_EMAIL || 'rh@empresa.com.br').toLowerCase();
  const senha = process.env.ADMIN_PASSWORD || config.getParam('senha_temp_padrao');
  run(
    `INSERT INTO usuarios (nome, email, setor, cargo, perfil, status, senha_hash, senha_temporaria, aprovado_em)
     VALUES ('Administrador RH', ?, 'Recursos Humanos', 'Administrador', 'rh', 'aprovado', ?, 1, datetime('now','localtime'))`,
    emailAdmin, bcrypt.hashSync(senha, 10),
  );
  permissoes.garantirPerfisBase();
  console.log(`[seed] Usuário RH criado: ${emailAdmin} (senha temporária; troca obrigatória no primeiro acesso)`);
}

/** Dados de demonstração: compradores, fornecedores, janelas e agendamentos. */
function demo() {
  garantirAdmin();
  if (get("SELECT 1 FROM usuarios WHERE email = 'compras@empresa.com.br'")) { console.log('[seed] Dados de demonstração já existem.'); return; }
  const hash = bcrypt.hashSync('Demo1234', 10);
  run("UPDATE usuarios SET senha_hash = ?, senha_temporaria = 0 WHERE perfil = 'rh'", hash);
  const comp = (nome, email, setor, status = 'aprovado') => Number(run(
    `INSERT INTO usuarios (nome, email, setor, cargo, matricula, perfil, status, senha_hash, senha_temporaria, aprovado_em)
     VALUES (?, ?, ?, 'Comprador(a)', ?, 'comprador', ?, ?, 0, datetime('now','localtime'))`,
    nome, email, setor, String(1000 + Math.floor(Math.random() * 9000)), status, status === 'aprovado' ? hash : null,
  ).lastInsertRowid);
  const c1 = comp('Ana Souza', 'compras@empresa.com.br', 'Compras – Básicos');
  const c2 = comp('Bruno Lima', 'bruno.lima@empresa.com.br', 'Compras – Ferramentas');
  comp('Carla Mendes', 'carla.mendes@empresa.com.br', 'Compras – Acabamentos', 'pendente');

  const forn = (razao, fantasia, cnpj, marca, rep, email) => Number(run(
    `INSERT INTO fornecedores (razao_social, nome_fantasia, cnpj, marca, representante, treinador, telefone, email, criado_por)
     VALUES (?, ?, ?, ?, ?, ?, '(11) 99999-0000', ?, ?)`, razao, fantasia, cnpj, marca, rep, rep, email, c1,
  ).lastInsertRowid);
  const f1 = forn('Cimentos Paulista S.A.', 'Cimentos Paulista', '11222333000181', 'Forte+', 'Marcos Pereira', 'marcos@cimentospaulista.com.br');
  const f2 = forn('Ferramentas Brasil Ltda.', 'FerraBR', '45997418000153', 'FerraPro', 'Juliana Rocha', 'juliana@ferrabr.com.br');
  const f3 = forn('Tintas Horizonte Ltda.', 'Horizonte', '27865757000102', 'Horizonte Color', 'Rafael Costa', 'rafael@tintashorizonte.com.br');

  // Janelas nas próximas 8 quintas-feiras + 4 passadas, conforme configuração inicial (15h30, 2 turmas)
  const hoje = new Date();
  const base = new Date(hoje);
  base.setDate(base.getDate() + ((4 - base.getDay() + 7) % 7) - 28);
  // Duas filiais: a padrão (renomeada) e uma segunda, com janelas no mesmo horário
  const matriz = get('SELECT MIN(id) AS id FROM filiais').id;
  run("UPDATE filiais SET nome = 'Matriz – Centro', cidade = 'São Paulo/SP', endereco = 'Av. Paulista, 1000 – Auditório 2' WHERE id = ?", matriz);
  const filial2 = Number(run("INSERT INTO filiais (nome, cidade, endereco) VALUES ('Filial Campinas', 'Campinas/SP', 'Rod. Dom Pedro I, km 140 – Sala de treinamento')").lastInsertRowid);
  const janelas = [];
  const janelas2 = [];
  for (let i = 0; i < 12; i++) {
    const d = new Date(base); d.setDate(base.getDate() + i * 7);
    const data = U.isoDate(d);
    const r = run(`INSERT INTO janelas (filial_id, data, turno, hora_inicio, hora_fim, duracao_min, intervalo_min, qtd_turmas, capacidade, criado_por)
                   VALUES (?, ?, 'tarde', '15:30', '17:40', 60, 10, 2, 15, 1)`, matriz, data);
    janelas.push({ id: Number(r.lastInsertRowid), data });
    const r2 = run(`INSERT INTO janelas (filial_id, data, turno, hora_inicio, hora_fim, duracao_min, intervalo_min, qtd_turmas, capacidade, criado_por)
                   VALUES (?, ?, 'tarde', '15:30', '17:40', 60, 10, 2, 12, 1)`, filial2, data);
    janelas2.push({ id: Number(r2.lastInsertRowid), data });
  }
  const ag = (janela, f, comprador, tema, categoria, status, extra = {}) => {
    const ano = new Date().getFullYear();
    const n = get('SELECT COUNT(*) AS n FROM agendamentos').n + 1;
    const r = run(
      `INSERT INTO agendamentos (protocolo, janela_id, fornecedor_id, comprador_id, tema, categoria, descricao, objetivo, conteudo, status, aceite_em, consulta_token, participantes, treinador_realizado)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now','localtime'), ?, ?, ?)`,
      `TH-${ano}-${String(n).padStart(5, '0')}`, janela.id, f, comprador, tema, categoria,
      `Treinamento sobre ${tema.toLowerCase()}.`, 'Capacitar a equipe de loja para orientar clientes.', 'Características, aplicação, diferenciais e dúvidas frequentes.',
      status, U.token(18), extra.participantes ? JSON.stringify(extra.participantes) : null, extra.treinador || null,
    );
    require('./services/comprovante').emitir(Number(r.lastInsertRowid), { motivo: 'Emissão inicial (demonstração)' });
  };
  ag(janelas[0], f1, c1, 'Linha de cimentos e argamassas', 'Materiais de construção', 'realizado', { participantes: [14, 12], treinador: 'Marcos Pereira' });
  ag(janelas[1], f2, c2, 'Ferramentas elétricas profissionais', 'Ferramentas e equipamentos', 'realizado', { participantes: [11, 13], treinador: 'Juliana Rocha' });
  ag(janelas[2], f3, c1, 'Sistema tintométrico', 'Produtos e lançamentos', 'nao_compareceu');
  ag(janelas[5], f1, c1, 'Impermeabilização', 'Instalação e aplicação', 'agendado');
  ag(janelas[6], f2, c2, 'Lançamentos da linha 2026', 'Produtos e lançamentos', 'confirmado');
  ag(janelas2[5], f3, c2, 'Cores e acabamentos', 'Produtos e lançamentos', 'agendado');
  ag(janelas2[6], f1, c1, 'Argamassas técnicas', 'Instalação e aplicação', 'confirmado');
  run("UPDATE janelas SET status = 'bloqueado', motivo_bloqueio = 'Evento interno – inventário', bloqueado_por = 1, bloqueado_em = datetime('now','localtime') WHERE id = ?", janelas[8].id);
  const ano = new Date().getFullYear();
  run("INSERT OR IGNORE INTO feriados (data, descricao) VALUES (?, 'Natal'), (?, 'Confraternização Universal')", `${ano}-12-25`, `${ano + 1}-01-01`);
  // Exemplo de perfil personalizado: RH só para consulta
  const consulta = Number(run("INSERT OR IGNORE INTO perfis (nome, descricao, area) VALUES ('RH – Consulta', 'Acompanha agenda, agendamentos e relatórios, sem alterar nada.', 'rh')").lastInsertRowid);
  if (consulta) for (const k of ['rh.dashboard', 'rh.calendario', 'rh.agendamentos.ver', 'rh.fornecedores.ver', 'rh.relatorios']) run('INSERT INTO perfil_permissoes (perfil_id, permissao) VALUES (?, ?)', consulta, k);
  permissoes.garantirPerfisBase();
  console.log('[seed] Dados de demonstração criados. Logins (senha Demo1234): rh@empresa.com.br, compras@empresa.com.br, bruno.lima@empresa.com.br');
}

module.exports = { garantirAdmin, demo };

if (require.main === module) {
  if (process.argv.includes('--demo')) demo();
  else garantirAdmin();
}
