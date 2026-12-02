'use strict';
const PDFDocument = require('pdfkit');
const QRCode = require('qrcode');
const { get, run, all } = require('../db');
const U = require('../util');
const config = require('./config');
const { BASE_URL } = require('./email');

function dadosAgendamento(id) {
  return U.ajustarTurmas(get(
    `SELECT a.*, j.data, j.turno, j.hora_inicio, j.hora_fim, j.duracao_min, j.intervalo_min, MIN(COALESCE(a.turmas_escolhidas, j.qtd_turmas), j.qtd_turmas) AS qtd_turmas, j.qtd_turmas AS janela_turmas, j.capacidade, j.filial_id,
            fl.nome AS filial_nome, fl.cidade AS filial_cidade, fl.endereco AS filial_endereco,
            f.razao_social, f.nome_fantasia, f.cnpj, f.email AS fornecedor_email, f.representante, f.treinador, f.telefone AS fornecedor_telefone, f.marca AS fornecedor_marca,
            u.nome AS comprador_nome, u.email AS comprador_email, u.telefone AS comprador_telefone
       FROM agendamentos a
       JOIN janelas j ON j.id = a.janela_id
       LEFT JOIN filiais fl ON fl.id = j.filial_id
       JOIN fornecedores f ON f.id = a.fornecedor_id
       JOIN usuarios u ON u.id = a.comprador_id
      WHERE a.id = ?`, id,
  ));
}

/** Substitui os marcadores do informativo pelos dados efetivamente cadastrados para o treinamento. */
function renderInformativo(texto, ag) {
  const turmas = U.turmasDaJanela(ag);
  const lista = turmas.map((t) => `a ${t.numero}ª turma às ${U.hBr(t.inicio)} até ${U.hBr(t.fim)}`);
  const listaTxt = lista.length > 1 ? `${lista.slice(0, -1).join(', ')} e ${lista[lista.length - 1]}` : lista[0];
  return String(texto)
    .replaceAll('{QTD_TURMAS}', `${U.extenso(ag.qtd_turmas)} (${ag.qtd_turmas})`)
    .replaceAll('{LISTA_TURMAS}', listaTxt)
    .replaceAll('{CAPACIDADE}', String(ag.capacidade))
    .replaceAll('{FILIAL}', ag.filial_nome || '')
    .replaceAll('{ENDERECO_FILIAL}', [ag.filial_endereco, ag.filial_cidade].filter(Boolean).join(' – ') || ag.filial_nome || '')
    .replaceAll('{ANTECEDENCIA_HORAS}', String(config.getInt('cancel_antecedencia_horas')))
    .replaceAll('{PENALIDADE_MESES}', String(config.getInt('penalidade_meses')));
}

function montarSnapshot(ag, informativo) {
  const mostrarContato = config.getParam('comprovante_contato_comprador') === '1';
  return {
    protocolo: ag.protocolo,
    status: ag.status,
    status_label: U.STATUS_AGENDAMENTO[ag.status],
    fornecedor: { razao_social: ag.razao_social, nome_fantasia: ag.nome_fantasia, cnpj: U.formatCnpj(ag.cnpj) },
    tema: ag.tema,
    categoria: ag.categoria,
    marca: ag.marca || ag.fornecedor_marca || '',
    filial: ag.filial_nome ? { nome: ag.filial_nome, endereco: [ag.filial_endereco, ag.filial_cidade].filter(Boolean).join(' – ') } : null,
    data: ag.data,
    dia_semana: U.diaSemana(ag.data),
    turmas: U.turmasDaJanela(ag),
    qtd_turmas: ag.qtd_turmas,
    capacidade: ag.capacidade,
    comprador: {
      nome: ag.comprador_nome,
      email: mostrarContato ? ag.comprador_email : null,
      telefone: mostrarContato ? ag.comprador_telefone : null,
    },
    motivo_cancelamento: ag.motivo_cancelamento || null,
    consulta_url: `${BASE_URL()}/consulta/${ag.consulta_token}`,
    informativo: renderInformativo(informativo.texto, ag),
    empresa: config.getParam('empresa_nome'),
  };
}

const CAMPOS_COMPARADOS = {
  status_label: 'Status', tema: 'Tema', categoria: 'Categoria', data: 'Data', 'filial.nome': 'Filial',
  'fornecedor.razao_social': 'Razão social', 'fornecedor.cnpj': 'CNPJ', 'comprador.nome': 'Comprador',
  horarios: 'Horários', informativo: 'Informativo',
};
function diferencas(antes, depois) {
  if (!antes) return [];
  const val = (s, k) => (k === 'horarios' ? s.turmas.map((t) => `${t.inicio}-${t.fim}`).join(', ') : k.split('.').reduce((o, p) => (o ? o[p] : undefined), s));
  return Object.entries(CAMPOS_COMPARADOS).filter(([k]) => val(antes, k) !== val(depois, k)).map(([, label]) => label);
}

/** Emite nova versão do comprovante (síncrono: pode ser chamado dentro de transação). */
function emitir(agendamentoId, { motivo = 'Emissão inicial', usuarioId = null } = {}) {
  const ag = dadosAgendamento(agendamentoId);
  const info = config.informativoAtual();
  const ultimo = get('SELECT * FROM comprovantes WHERE agendamento_id = ? ORDER BY versao DESC LIMIT 1', agendamentoId);
  const snap = montarSnapshot(ag, info);
  snap.alteracoes = ultimo ? diferencas(JSON.parse(ultimo.snapshot), snap) : [];
  const versao = ultimo ? ultimo.versao + 1 : 1;
  snap.versao = versao;
  snap.emitido_em = U.isoDateTime();
  run(
    'INSERT INTO comprovantes (agendamento_id, versao, snapshot, informativo_versao_id, motivo, gerado_por) VALUES (?, ?, ?, ?, ?, ?)',
    agendamentoId, versao, JSON.stringify(snap), info.id, motivo, usuarioId,
  );
  return get('SELECT * FROM comprovantes WHERE agendamento_id = ? AND versao = ?', agendamentoId, versao);
}

function versoes(agendamentoId) {
  return all(
    `SELECT c.*, u.nome AS gerado_por_nome FROM comprovantes c LEFT JOIN usuarios u ON u.id = c.gerado_por
      WHERE c.agendamento_id = ? ORDER BY c.versao DESC`, agendamentoId,
  );
}
function versao(agendamentoId, v) {
  return v
    ? get('SELECT * FROM comprovantes WHERE agendamento_id = ? AND versao = ?', agendamentoId, v)
    : get('SELECT * FROM comprovantes WHERE agendamento_id = ? ORDER BY versao DESC LIMIT 1', agendamentoId);
}

// As fontes padrão do PDF usam WinAnsi: remove emojis e símbolos fora dessa faixa.
const limpar = (s) => String(s ?? '').replace(/[^\x09\x0A\x0D\x20-\xFF–—‘’“”•ªº]/g, '').trim();

const COR = { primaria: '#0f3d5e', clara: '#e8f1f8', texto: '#1f2937', cinza: '#6b7280', alerta: '#b45309', alertaFundo: '#fff7e6', perigo: '#b91c1c' };

/** Gera o PDF do comprovante a partir do snapshot da versão (o documento reflete exatamente o que foi emitido). */
async function gerarPdf(comprovanteRow) {
  const s = JSON.parse(comprovanteRow.snapshot);
  const qr = await QRCode.toBuffer(s.consulta_url, { margin: 1, width: 220, errorCorrectionLevel: 'M' });
  const doc = new PDFDocument({ size: 'A4', margin: 48, info: { Title: `Comprovante ${s.protocolo}`, Author: 'Training Hub' } });
  const chunks = [];
  doc.on('data', (c) => chunks.push(c));
  const fim = new Promise((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));
  const W = doc.page.width - 96;

  // Cabeçalho
  doc.rect(0, 0, doc.page.width, 78).fill(COR.primaria);
  doc.fillColor('#fff').font('Helvetica-Bold').fontSize(20).text('TRAINING HUB', 48, 22);
  doc.font('Helvetica').fontSize(9).text(limpar(s.empresa), 48, 48);
  doc.font('Helvetica').fontSize(9).text(`Versão ${s.versao}  •  Emitido em ${U.dataBr(s.emitido_em)}`, 48, 48, { width: W, align: 'right' });

  doc.moveDown(0).fillColor(COR.texto);
  doc.y = 100;
  doc.font('Helvetica-Bold').fontSize(16).text('COMPROVANTE DE AGENDAMENTO', 48, doc.y);
  doc.moveDown(0.6);

  // Protocolo + status + QR
  const yBox = doc.y;
  doc.roundedRect(48, yBox, W, 84, 6).fill(COR.clara);
  doc.fillColor(COR.cinza).font('Helvetica').fontSize(9).text('PROTOCOLO', 62, yBox + 12);
  doc.fillColor(COR.primaria).font('Helvetica-Bold').fontSize(18).text(s.protocolo, 62, yBox + 24);
  const cancelado = s.status.startsWith('cancelado') || s.status === 'reagendado';
  doc.fillColor(COR.cinza).font('Helvetica').fontSize(9).text('STATUS', 62, yBox + 50);
  doc.fillColor(cancelado ? COR.perigo : '#047857').font('Helvetica-Bold').fontSize(11).text(s.status_label.toUpperCase(), 62, yBox + 62);
  doc.image(qr, 48 + W - 76, yBox + 6, { width: 72 });
  doc.fillColor(COR.cinza).font('Helvetica').fontSize(7).text('Consulte pelo QR Code', 48 + W - 190, yBox + 64, { width: 110, align: 'right' });
  doc.y = yBox + 100;

  // Dados formais
  const linha = (rotulo, valor) => {
    const y = doc.y;
    doc.fillColor(COR.cinza).font('Helvetica').fontSize(9).text(rotulo, 48, y, { width: 150 });
    doc.fillColor(COR.texto).font('Helvetica-Bold').fontSize(10).text(limpar(valor) || '-', 200, y, { width: W - 152 });
    doc.y = Math.max(doc.y, y + 14) + 4;
    doc.moveTo(48, doc.y - 2).lineTo(48 + W, doc.y - 2).lineWidth(0.5).strokeColor('#e5e7eb').stroke();
  };
  doc.fillColor(COR.primaria).font('Helvetica-Bold').fontSize(11).text('1. DADOS DO AGENDAMENTO', 48, doc.y);
  doc.moveDown(0.5);
  linha('Fornecedor (razão social)', s.fornecedor.razao_social);
  if (s.fornecedor.nome_fantasia) linha('Nome fantasia', s.fornecedor.nome_fantasia);
  linha('CNPJ', s.fornecedor.cnpj);
  linha('Tema do treinamento', s.tema);
  linha('Categoria', s.categoria);
  if (s.marca) linha('Marca', s.marca);
  if (s.filial) linha('Local (filial)', [s.filial.nome, s.filial.endereco].filter(Boolean).join(' – '));
  linha('Data', `${U.dataBr(s.data)} (${s.dia_semana})`);
  linha('Horários', s.turmas.map((t) => `${t.numero}ª turma: ${U.hBr(t.inicio)} às ${U.hBr(t.fim)}`).join('   |   '));
  linha('Quantidade de turmas', String(s.qtd_turmas));
  linha('Comprador responsável', s.comprador.nome);
  if (s.comprador.email || s.comprador.telefone) linha('Contato do comprador', [s.comprador.email, s.comprador.telefone].filter(Boolean).join('  •  '));
  if (s.motivo_cancelamento && cancelado) linha('Motivo do cancelamento', s.motivo_cancelamento);
  if (s.alteracoes && s.alteracoes.length) linha('Alterações nesta versão', s.alteracoes.join(', '));

  // Informativo obrigatório
  doc.moveDown(0.8);
  if (doc.y > doc.page.height - 260) doc.addPage();
  doc.fillColor(COR.primaria).font('Helvetica-Bold').fontSize(11).text('2. INFORMATIVO OBRIGATÓRIO AO FORNECEDOR/TREINADOR', 48, doc.y);
  doc.moveDown(0.5);
  const texto = limpar(s.informativo);
  doc.font('Helvetica').fontSize(9.5);
  const altura = doc.heightOfString(texto, { width: W - 28, lineGap: 2 }) + 24;
  const yInfo = doc.y;
  doc.roundedRect(48, yInfo, W, altura, 6).fillAndStroke(COR.alertaFundo, '#f5c26b');
  const [primeira, ...resto] = texto.split('\n');
  doc.fillColor(COR.alerta).font('Helvetica-Bold').fontSize(10.5).text(primeira, 62, yInfo + 12, { width: W - 28 });
  doc.fillColor(COR.texto).font('Helvetica').fontSize(9.5).text(resto.join('\n'), 62, doc.y, { width: W - 28, lineGap: 2 });

  // Rodapé (zera a margem inferior para não abrir página nova)
  doc.page.margins.bottom = 0;
  doc.fillColor(COR.cinza).font('Helvetica').fontSize(7.5).text(
    `Documento gerado automaticamente pelo Training Hub. Consulta de autenticidade: ${s.consulta_url}`,
    48, doc.page.height - 60, { width: W, align: 'center' },
  );
  doc.end();
  return fim;
}

module.exports = { dadosAgendamento, renderInformativo, emitir, versoes, versao, gerarPdf };
