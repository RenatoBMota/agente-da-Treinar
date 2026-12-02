'use strict';
const path = require('node:path');
const express = require('express');
const mw = require('./middleware');
const { get } = require('./db');
const U = require('./util');

// Versão dos arquivos estáticos: muda sempre que o CSS/JS muda, para o navegador não usar cópia antiga
const ESTATICOS = path.join(__dirname, '..', 'public');
const VERSAO = require('node:crypto').createHash('sha1')
  .update(['css/style.css', 'js/app.js'].map((f) => require('node:fs').readFileSync(path.join(ESTATICOS, f))).join(''))
  .digest('hex').slice(0, 10);

function criarApp() {
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.set('trust proxy', process.env.TRUST_PROXY === '1' ? 1 : false);
  app.disable('x-powered-by');

  app.use(mw.seguranca);
  app.use((req, res, next) => { res.locals.v = VERSAO; next(); });
  // Verificação de saúde (usada pelo Docker)
  app.get('/saude', (req, res) => res.type('text').send('ok'));
  app.use('/static', express.static(ESTATICOS, { maxAge: '30d' }));
  app.use(express.urlencoded({ extended: true, limit: '200kb' }));
  app.use(mw.sessao());
  app.use(mw.carregarUsuario);
  app.use(mw.flash);
  app.use(mw.csrf);

  // Consulta pública via QR Code: mostra só o essencial, sem dados pessoais
  app.get('/consulta/:token', (req, res) => {
    const ag = get(
      `SELECT a.protocolo, a.status, a.tema, j.data, j.hora_inicio, j.duracao_min, j.intervalo_min, MIN(COALESCE(a.turmas_escolhidas, j.qtd_turmas), j.qtd_turmas) AS qtd_turmas, j.qtd_turmas AS janela_turmas, f.razao_social, f.cnpj,
              fl.nome AS filial_nome, fl.cidade AS filial_cidade, fl.endereco AS filial_endereco
         FROM agendamentos a JOIN janelas j ON j.id = a.janela_id JOIN fornecedores f ON f.id = a.fornecedor_id LEFT JOIN filiais fl ON fl.id = j.filial_id
        WHERE a.consulta_token = ?`, String(req.params.token),
    );
    if (!ag) return res.status(404).render('public/consulta', { titulo: 'Consulta de agendamento', ag: null });
    res.render('public/consulta', { titulo: 'Consulta de agendamento', ag, turmas: U.turmasDaJanela(ag) });
  });

  app.use(require('./routes/auth'));
  app.use('/app', mw.exigirLogin, mw.exigirPerfil('comprador'), require('./routes/comprador'));
  app.use('/rh', mw.exigirLogin, mw.exigirPerfil('rh'), require('./routes/rh'));

  app.use((req, res) => res.status(404).render('erro', { titulo: 'Página não encontrada', mensagem: 'O endereço acessado não existe.' }));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    console.error(err);
    res.status(500).render('erro', { titulo: 'Erro inesperado', mensagem: 'Ocorreu um erro ao processar sua solicitação. Tente novamente.' });
  });
  return app;
}

module.exports = { criarApp };
