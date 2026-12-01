'use strict';
const { get, run, all } = require('../db');

const INFORMATIVO_PADRAO = `ATENÇÃO FORNECEDOR/TREINADOR!

Temos algumas informações para te passar antes de realizar o seu treinamento. Queremos que você transforme o seu conhecimento em desenvolvimento para a nossa equipe, e por isso te orientamos:

- O treinamento ocorre em {QTD_TURMAS} turma(s), sendo {LISTA_TURMAS};
- Cada turma terá em média de 12 a 15 participantes, podendo variar para mais ou para menos a depender da rotina no dia;
- Não é permitido coffee break, marmitas ou sacolinhas com comidas, em hipótese alguma;
- Brindes são permitidos, seja para eventuais sorteios ou entrega para toda equipe;
- Se precisar cancelar o treinamento, você tem o prazo de {ANTECEDENCIA_HORAS}h antes do evento. Cancelamentos no dia, o fornecedor só poderá marcar treinamento com {PENALIDADE_MESES} meses após.

Agradecemos pela compreensão das informações. Dúvidas fale com o comprador(a).`;

const CATEGORIAS_PADRAO = [
  'Produtos e lançamentos', 'Materiais de construção', 'Ferramentas e equipamentos', 'Instalação e aplicação',
  'Conhecimento técnico', 'Novas tecnologias', 'Treinamento comercial', 'Outros',
].join('\n');

/** Parâmetros administráveis pelo RH (nada de regra de negócio fixa no código). */
const DEFAULTS = {
  empresa_nome: 'Training Hub',
  senha_temp_modo: 'padrao', // 'padrao' (senha única definida abaixo) | 'individual' (aleatória por usuário)
  senha_temp_padrao: '12345678',
  matricula_obrigatoria: '0',
  reset_validade_min: '60',
  cancel_antecedencia_horas: '48',
  penalidade_meses: '3',
  penalidade_fora_prazo: 'manual', // 'manual' (RH analisa) | 'automatica'
  padrao_turno: 'tarde',
  padrao_hora_inicio: '15:30',
  padrao_duracao: '60',
  padrao_intervalo: '10',
  padrao_qtd_turmas: '2',
  padrao_capacidade: '15',
  categorias: CATEGORIAS_PADRAO,
  lembretes: '7d,3d,48h,24h',
  lembretes_comprador: '1',
  lembretes_fornecedor: '1',
  lembretes_rh: '0',
  rh_email_notificacoes: '',
  comprovante_contato_comprador: '1',
};

function getParam(chave) {
  const r = get('SELECT valor FROM parametros WHERE chave = ?', chave);
  return r ? r.valor : DEFAULTS[chave];
}
function getInt(chave) {
  return parseInt(getParam(chave), 10);
}
function getAll() {
  const out = { ...DEFAULTS };
  for (const r of all('SELECT chave, valor FROM parametros')) out[r.chave] = r.valor;
  return out;
}
function setParam(chave, valor) {
  run('INSERT INTO parametros (chave, valor) VALUES (?, ?) ON CONFLICT(chave) DO UPDATE SET valor = excluded.valor', chave, String(valor));
}
function categorias() {
  return String(getParam('categorias')).split('\n').map((s) => s.trim()).filter(Boolean);
}

function informativoAtual() {
  let v = get('SELECT * FROM informativo_versoes ORDER BY id DESC LIMIT 1');
  if (!v) {
    run('INSERT INTO informativo_versoes (texto) VALUES (?)', INFORMATIVO_PADRAO);
    v = get('SELECT * FROM informativo_versoes ORDER BY id DESC LIMIT 1');
  }
  return v;
}

module.exports = { DEFAULTS, getParam, getInt, getAll, setParam, categorias, informativoAtual, INFORMATIVO_PADRAO };
