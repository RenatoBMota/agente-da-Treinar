'use strict';
process.env.TZ = process.env.TZ || 'America/Sao_Paulo';

const { criarApp } = require('./app');
const { garantirAdmin } = require('./seed');
const tarefas = require('./services/tarefas');

garantirAdmin();
const PORT = Number(process.env.PORT || 3000);
criarApp().listen(PORT, () => {
  console.log(`Training Hub rodando em http://localhost:${PORT}`);
  tarefas.iniciar();
});
