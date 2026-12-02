'use strict';
const crypto = require('node:crypto');

const pad = (n) => String(n).padStart(2, '0');

/** Data local no formato YYYY-MM-DD. */
function isoDate(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function isoDateTime(d = new Date()) {
  return `${isoDate(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
function parseDate(s) {
  const [y, m, d] = String(s).split('-').map(Number);
  return new Date(y, m - 1, d);
}
function parseDateTime(data, hora) {
  const d = parseDate(data);
  const [h, mi] = String(hora).split(':').map(Number);
  d.setHours(h, mi, 0, 0);
  return d;
}
/** Soma meses mantendo o dia (08/07 -> 08/10); se o dia não existir no mês destino, usa o último dia. */
function addMonths(dateStr, months) {
  const d = parseDate(dateStr);
  const day = d.getDate();
  const r = new Date(d.getFullYear(), d.getMonth() + months, 1);
  const last = new Date(r.getFullYear(), r.getMonth() + 1, 0).getDate();
  r.setDate(Math.min(day, last));
  return isoDate(r);
}
function addDays(dateStr, n) {
  const d = parseDate(dateStr);
  d.setDate(d.getDate() + n);
  return isoDate(d);
}
function toMin(hhmm) {
  const [h, m] = String(hhmm).split(':').map(Number);
  return h * 60 + m;
}
function fromMin(min) {
  return `${pad(Math.floor(min / 60))}:${pad(min % 60)}`;
}
/** 15:30 -> 15h30 */
function hBr(hhmm) {
  const [h, m] = String(hhmm).split(':');
  return `${h}h${m}`;
}
function dataBr(s) {
  if (!s) return '';
  const [d, t] = String(s).split(' ');
  const [y, m, dd] = d.split('-');
  return `${dd}/${m}/${y}${t ? ' ' + t.slice(0, 5) : ''}`;
}

const DIAS_SEMANA = ['Domingo', 'Segunda-feira', 'Terça-feira', 'Quarta-feira', 'Quinta-feira', 'Sexta-feira', 'Sábado'];
const DIAS_CURTOS = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
const MESES = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];
function diaSemana(dateStr) {
  return DIAS_SEMANA[parseDate(dateStr).getDay()];
}

/** Calcula as turmas de uma janela a partir do horário inicial, duração e intervalo. */
function turmasDaJanela(j) {
  const out = [];
  let ini = toMin(j.hora_inicio);
  for (let i = 0; i < j.qtd_turmas; i++) {
    out.push({ numero: i + 1, inicio: fromMin(ini), fim: fromMin(ini + j.duracao_min) });
    ini += j.duracao_min + j.intervalo_min;
  }
  return out;
}
function horaFim(horaInicio, duracao, intervalo, qtd) {
  return fromMin(toMin(horaInicio) + qtd * duracao + (qtd - 1) * intervalo);
}
/** Agendamento com menos turmas que a janela: o horário de término passa a ser o da última turma escolhida. */
function ajustarTurmas(ag) {
  if (ag && ag.janela_turmas && ag.qtd_turmas < ag.janela_turmas) ag.hora_fim = horaFim(ag.hora_inicio, ag.duracao_min, ag.intervalo_min, ag.qtd_turmas);
  return ag;
}

const EXTENSO = ['zero', 'uma', 'duas', 'três', 'quatro', 'cinco', 'seis', 'sete', 'oito', 'nove', 'dez'];
function extenso(n) {
  return EXTENSO[n] || String(n);
}

function soDigitos(s) {
  return String(s || '').replace(/\D/g, '');
}
function cnpjValido(v) {
  const c = soDigitos(v);
  if (c.length !== 14 || /^(\d)\1{13}$/.test(c)) return false;
  const calc = (len) => {
    const pesos = len === 12 ? [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2] : [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
    const soma = pesos.reduce((acc, p, i) => acc + Number(c[i]) * p, 0);
    const r = soma % 11;
    return r < 2 ? 0 : 11 - r;
  };
  return calc(12) === Number(c[12]) && calc(13) === Number(c[13]);
}
function formatCnpj(v) {
  const c = soDigitos(v);
  if (c.length !== 14) return v || '';
  return c.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5');
}
function emailValido(e) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(e || '').trim());
}
function token(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}
function sha256(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex');
}
function senhaForte(s) {
  return typeof s === 'string' && s.length >= 8 && /[A-Za-z]/.test(s) && /\d/.test(s);
}

const STATUS_AGENDAMENTO = {
  agendado: 'Agendado',
  confirmado: 'Confirmado',
  realizado: 'Realizado',
  cancelado_fornecedor: 'Cancelado pelo fornecedor',
  cancelado_empresa: 'Cancelado pela empresa',
  nao_compareceu: 'Não compareceu',
  reagendado: 'Reagendado',
};
const STATUS_ATIVOS = ['agendado', 'confirmado'];
const TURNOS = { manha: 'Manhã', tarde: 'Tarde', noite: 'Noite' };

module.exports = {
  isoDate, isoDateTime, parseDate, parseDateTime, addMonths, addDays, toMin, fromMin, hBr, dataBr,
  diaSemana, DIAS_SEMANA, DIAS_CURTOS, MESES, turmasDaJanela, horaFim, ajustarTurmas, extenso,
  soDigitos, cnpjValido, formatCnpj, emailValido, token, sha256, senhaForte,
  STATUS_AGENDAMENTO, STATUS_ATIVOS, TURNOS,
};
