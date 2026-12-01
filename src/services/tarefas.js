'use strict';
const { all, get, run } = require('../db');
const U = require('../util');
const config = require('./config');
const penalidades = require('./penalidades');
const notificacoes = require('./notificacoes');

/** "7d,3d,48h,24h" -> [{chave:'7d', horas:168, rotulo:'em 7 dias'}, ...] */
function prazosLembrete() {
  return String(config.getParam('lembretes') || '')
    .split(',').map((s) => s.trim().toLowerCase()).filter((s) => /^\d+[dh]$/.test(s))
    .map((chave) => {
      const n = parseInt(chave, 10);
      const dias = chave.endsWith('d');
      return { chave, horas: dias ? n * 24 : n, rotulo: dias ? `em ${n} dia(s)` : `em ${n} hora(s)` };
    })
    .sort((a, b) => b.horas - a.horas);
}

/**
 * Para cada agendamento ativo, envia apenas o lembrete do menor prazo já atingido.
 * Prazos que passaram antes mesmo da reserva existir são marcados como dispensados.
 */
async function processarLembretes(agora = new Date()) {
  const prazos = prazosLembrete();
  if (!prazos.length) return 0;
  const destinos = {
    paraComprador: config.getParam('lembretes_comprador') === '1',
    paraFornecedor: config.getParam('lembretes_fornecedor') === '1',
    paraRh: config.getParam('lembretes_rh') === '1',
  };
  const ags = all(
    `SELECT a.id, a.criado_em, j.data, j.hora_inicio FROM agendamentos a JOIN janelas j ON j.id = a.janela_id
      WHERE a.status IN ('agendado','confirmado') AND j.data >= ?`, U.isoDate(agora),
  );
  let enviados = 0;
  for (const ag of ags) {
    const inicio = U.parseDateTime(ag.data, ag.hora_inicio);
    const horas = (inicio - agora) / 3600000;
    if (horas <= 0) continue;
    const pendentes = prazos.filter((p) => horas <= p.horas && !get('SELECT 1 FROM lembretes_enviados WHERE agendamento_id = ? AND chave = ?', ag.id, p.chave));
    if (!pendentes.length) continue;
    const alvo = pendentes[pendentes.length - 1];
    const criado = new Date(ag.criado_em.replace(' ', 'T'));
    for (const p of pendentes) run('INSERT OR IGNORE INTO lembretes_enviados (agendamento_id, chave) VALUES (?, ?)', ag.id, p.chave);
    const momentoDoPrazo = new Date(inicio.getTime() - alvo.horas * 3600000);
    if (criado < momentoDoPrazo) {
      try {
        await notificacoes.lembrete(ag.id, alvo.rotulo, destinos);
        enviados++;
      } catch (e) { console.error('[lembrete]', e.message); }
    }
  }
  return enviados;
}

function limparSessoes() {
  run('DELETE FROM sessoes WHERE expira < ?', Date.now());
  run("DELETE FROM tokens WHERE expira_em < datetime('now','localtime','-30 days')");
}

async function executar() {
  try {
    penalidades.encerrarVencidas();
    await processarLembretes();
    limparSessoes();
  } catch (e) {
    console.error('[tarefas]', e);
  }
}

function iniciar(intervaloMs = 10 * 60 * 1000) {
  executar();
  return setInterval(executar, intervaloMs).unref();
}

module.exports = { iniciar, executar, processarLembretes, prazosLembrete };
