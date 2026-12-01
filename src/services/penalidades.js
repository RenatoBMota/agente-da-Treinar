'use strict';
const { all, get, run } = require('../db');
const U = require('../util');
const config = require('./config');

/** Penalidade ativa para o CNPJ (o bloqueio é do fornecedor, não do comprador). */
function ativaPorCnpj(cnpj) {
  return get(
    "SELECT * FROM penalidades WHERE cnpj = ? AND status = 'ativa' AND fim > ? ORDER BY fim DESC LIMIT 1",
    U.soDigitos(cnpj), U.isoDate(),
  );
}

function aplicar({ fornecedor, agendamentoId = null, motivo, inicio = U.isoDate(), meses, automatica = true, usuarioId = null }) {
  const m = meses ?? config.getInt('penalidade_meses');
  const fim = U.addMonths(inicio, m);
  const r = run(
    `INSERT INTO penalidades (fornecedor_id, cnpj, agendamento_id, motivo, inicio, fim, automatica, criado_por)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    fornecedor.id, U.soDigitos(fornecedor.cnpj), agendamentoId, motivo, inicio, fim, automatica ? 1 : 0, usuarioId,
  );
  return get('SELECT * FROM penalidades WHERE id = ?', Number(r.lastInsertRowid));
}

/** Liberação automática: encerra penalidades cujo prazo terminou. Retorna as encerradas. */
function encerrarVencidas() {
  const vencidas = all("SELECT * FROM penalidades WHERE status = 'ativa' AND fim <= ?", U.isoDate());
  for (const p of vencidas) {
    run("UPDATE penalidades SET status = 'encerrada', encerrada_em = datetime('now','localtime') WHERE id = ?", p.id);
    run("INSERT INTO auditoria (acao, entidade, entidade_id, detalhes) VALUES ('penalidade_encerrada', 'penalidade', ?, ?)",
      p.id, JSON.stringify({ cnpj: p.cnpj, fim: p.fim }));
  }
  return vencidas;
}

function listar(filtros = {}) {
  const where = [];
  const params = [];
  if (filtros.situacao === 'ativa') { where.push("p.status = 'ativa' AND p.fim > ?"); params.push(U.isoDate()); }
  else if (filtros.situacao) { where.push('p.status = ?'); params.push(filtros.situacao); }
  if (filtros.q) {
    where.push('(f.razao_social LIKE ? OR f.nome_fantasia LIKE ? OR p.cnpj LIKE ?)');
    params.push(`%${filtros.q}%`, `%${filtros.q}%`, `%${U.soDigitos(filtros.q) || filtros.q}%`);
  }
  return all(
    `SELECT p.*, f.razao_social, f.nome_fantasia, a.protocolo, u.nome AS criado_por_nome, ue.nome AS encerrada_por_nome
       FROM penalidades p
       JOIN fornecedores f ON f.id = p.fornecedor_id
       LEFT JOIN agendamentos a ON a.id = p.agendamento_id
       LEFT JOIN usuarios u ON u.id = p.criado_por
       LEFT JOIN usuarios ue ON ue.id = p.encerrada_por
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY p.criado_em DESC`, ...params,
  );
}

module.exports = { ativaPorCnpj, aplicar, encerrarVencidas, listar };
