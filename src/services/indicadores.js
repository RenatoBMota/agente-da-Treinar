'use strict';
const { get, all } = require('../db');
const U = require('../util');
const agendamentos = require('./agendamentos');
const { sqlIn } = require('./filiais');

/** Filtro de filial para consultas sobre a tabela janelas (alias j). null = todas. */
const fj = (ids) => (ids ? `AND ${sqlIn('j.filial_id', ids)}` : '');

const CANCELADOS = ['cancelado_fornecedor', 'cancelado_empresa'];

function ocupacao(de, ate, ids = null) {
  const r = get(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN a.id IS NOT NULL THEN 1 ELSE 0 END) AS ocupadas
       FROM janelas j
       LEFT JOIN agendamentos a ON a.janela_id = j.id AND a.status IN ('agendado','confirmado','realizado','nao_compareceu')
      WHERE j.status = 'disponivel' AND j.data BETWEEN ? AND ? ${fj(ids)}`, de, ate,
  );
  const bloqueadas = get(`SELECT COUNT(*) AS n FROM janelas j WHERE j.status = 'bloqueado' AND j.data BETWEEN ? AND ? ${fj(ids)}`, de, ate).n;
  return { total: r.total, ocupadas: r.ocupadas || 0, bloqueadas, taxa: r.total ? Math.round(((r.ocupadas || 0) / r.total) * 100) : 0 };
}

function contar(lista, chave) {
  const m = new Map();
  for (const it of lista) { const k = typeof chave === 'function' ? chave(it) : it[chave]; m.set(k, (m.get(k) || 0) + 1); }
  return [...m.entries()].map(([nome, qtd]) => ({ nome, qtd })).sort((a, b) => b.qtd - a.qtd);
}

/** Indicadores gerenciais calculados sobre uma lista de agendamentos já filtrada. */
function gerenciais(lista, de, ate, ids = null) {
  const considerados = lista.filter((a) => a.status !== 'reagendado');
  const realizados = lista.filter((a) => a.status === 'realizado');
  const cancelados = lista.filter((a) => CANCELADOS.includes(a.status));
  const somaPart = realizados.reduce((s, a) => s + (a.total_participantes || 0), 0);
  const reincidentes = contar(cancelados.filter((a) => a.status === 'cancelado_fornecedor'), (a) => `${a.razao_social} (${U.formatCnpj(a.cnpj)})`).filter((x) => x.qtd >= 2);
  return {
    ocupacao: ocupacao(de, ate, ids),
    porFilial: contar(considerados, (a) => a.filial_nome || '-'),
    total: considerados.length,
    realizados: realizados.length,
    cancelados: cancelados.length,
    taxaCancelamento: considerados.length ? Math.round((cancelados.length / considerados.length) * 100) : 0,
    naoCompareceu: lista.filter((a) => a.status === 'nao_compareceu').length,
    fornecedoresParticipantes: new Set(realizados.map((a) => a.fornecedor_id)).size,
    fornecedoresAgendados: new Set(considerados.map((a) => a.fornecedor_id)).size,
    porComprador: contar(considerados, 'comprador_nome'),
    porCategoria: contar(considerados.filter((a) => !CANCELADOS.includes(a.status)), 'categoria'),
    totalParticipantes: somaPart,
    mediaParticipantes: realizados.length ? Math.round((somaPart / realizados.length) * 10) / 10 : 0,
    reincidentes,
  };
}

function dashboard(ids = null) {
  const hoje = U.isoDate();
  const d = new Date();
  const inicioMes = U.isoDate(new Date(d.getFullYear(), d.getMonth(), 1));
  const fimMes = U.isoDate(new Date(d.getFullYear(), d.getMonth() + 1, 0));
  const n = (sql, ...p) => get(sql, ...p).n;

  const meses = [];
  for (let i = 5; i >= 0; i--) {
    const ini = new Date(d.getFullYear(), d.getMonth() - i, 1);
    const fim = new Date(d.getFullYear(), d.getMonth() - i + 1, 0);
    const r = get(
      `SELECT SUM(CASE WHEN a.status IN ('agendado','confirmado','realizado','nao_compareceu') THEN 1 ELSE 0 END) AS ativos,
              SUM(CASE WHEN a.status = 'realizado' THEN 1 ELSE 0 END) AS realizados,
              SUM(CASE WHEN a.status IN ('cancelado_fornecedor','cancelado_empresa') THEN 1 ELSE 0 END) AS cancelados
         FROM agendamentos a JOIN janelas j ON j.id = a.janela_id WHERE j.data BETWEEN ? AND ? ${fj(ids)}`, U.isoDate(ini), U.isoDate(fim),
    );
    meses.push({ rotulo: `${U.MESES[ini.getMonth()].slice(0, 3)}/${String(ini.getFullYear()).slice(2)}`, ativos: r.ativos || 0, realizados: r.realizados || 0, cancelados: r.cancelados || 0 });
  }

  return {
    agendados: n(`SELECT COUNT(*) AS n FROM agendamentos a JOIN janelas j ON j.id = a.janela_id WHERE a.status IN ('agendado','confirmado') AND j.data >= ? ${fj(ids)}`, hoje),
    realizados: n(`SELECT COUNT(*) AS n FROM agendamentos a JOIN janelas j ON j.id = a.janela_id WHERE a.status = 'realizado' ${fj(ids)}`),
    cancelamentos: n(`SELECT COUNT(*) AS n FROM agendamentos a JOIN janelas j ON j.id = a.janela_id WHERE a.status IN ('cancelado_fornecedor','cancelado_empresa') ${fj(ids)}`),
    fornecedoresAtivos: n(
      `SELECT COUNT(DISTINCT a.fornecedor_id) AS n FROM agendamentos a JOIN janelas j ON j.id = a.janela_id
        WHERE a.status IN ('agendado','confirmado','realizado') AND j.data >= date(?, '-12 months') ${fj(ids)}`, hoje),
    fornecedoresPenalizados: n("SELECT COUNT(DISTINCT cnpj) AS n FROM penalidades WHERE status = 'ativa' AND fim > ?", hoje),
    solicitacoesPendentes: n("SELECT COUNT(*) AS n FROM usuarios WHERE status = 'pendente'"),
    janelasDisponiveis: n(
      `SELECT COUNT(*) AS n FROM janelas j WHERE j.status = 'disponivel' AND j.data >= ? ${fj(ids)}
          AND NOT EXISTS (SELECT 1 FROM agendamentos a WHERE a.janela_id = j.id AND a.status IN ('agendado','confirmado','realizado','nao_compareceu'))`, hoje),
    janelasBloqueadas: n(`SELECT COUNT(*) AS n FROM janelas j WHERE j.status = 'bloqueado' AND j.data >= ? ${fj(ids)}`, hoje),
    ocupacaoMes: ocupacao(inicioMes, fimMes, ids),
    proximos: agendamentos.listar({ status: ['agendado', 'confirmado'], de: hoje, ordem: 'asc', filialIds: ids }).slice(0, 8),
    pendentesRealizacao: agendamentos.listar({ status: ['agendado', 'confirmado'], ate: U.addDays(hoje, -1), ordem: 'asc', filialIds: ids }).length
      + agendamentos.listar({ status: ['agendado', 'confirmado'], de: hoje, ate: hoje, filialIds: ids }).filter((a) => U.parseDateTime(a.data, a.hora_fim) < new Date()).length,
    pendentesAnalise: agendamentos.listar({ pendenteAnalise: true, filialIds: ids }),
    categorias: all(
      `SELECT a.categoria AS nome, COUNT(*) AS qtd FROM agendamentos a JOIN janelas j ON j.id = a.janela_id
        WHERE a.status NOT IN ('cancelado_fornecedor','cancelado_empresa','reagendado') ${fj(ids)}
        GROUP BY a.categoria ORDER BY qtd DESC LIMIT 6`),
    meses,
  };
}

module.exports = { dashboard, gerenciais, ocupacao };
