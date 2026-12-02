'use strict';
const path = require('node:path');
const express = require('express');
const mw = require('./middleware');
const { get } = require('./db');
const U = require('./util');

function criarApp() {
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.set('trust proxy', process.env.TRUST_PROXY === '1' ? 1 : false);
  app.disable('x-powered-by');

  app.use(mw.seguranca);
  // Verificação de saúde (usada pelo Docker)
  app.get('/saude', (req, res) => res.type('text').send('ok'));
  app.use('/static', express.static(path.join(__dirname, '..', 'public'), { maxAge: '1h' }));
  app.use(express.urlencoded({ extended: true, limit: '200kb' }));
  app.use(mw.sessao());
  app.use(mw.carregarUsuario);
  app.use(mw.flash);
  app.use(mw.csrf);

  // Consulta pública via QR Code: mostra só o essencial, sem dados pessoais
  app.get('/consulta/:token', (req, res) => {
    const ag = get(
      `SELECT a.protocolo, a.status, a.tema, j.data, j.hora_inicio, j.duracao_min, j.intervalo_min, j.qtd_turmas, f.razao_social, f.cnpj
         FROM agendamentos a JOIN janelas j ON j.id = a.janela_id JOIN fornecedores f ON f.id = a.fornecedor_id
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
