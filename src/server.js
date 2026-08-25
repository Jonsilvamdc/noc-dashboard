'use strict';

const path = require('path');
const express = require('express');
const apiRouter = require('./routes/api');
const zabbix = require('./zabbix');

const PORT = Number(process.env.PORT) || 3000;
const REFRESH_INTERVAL = Number(process.env.ZABBIX_REFRESH_INTERVAL) || 30000;

const app = express();

// Não expõe o header "X-Powered-By: Express" nas respostas.
app.disable('x-powered-by');

app.use(express.json());

// Endpoint que informa ao frontend o intervalo de atualização configurado,
// sem nunca expor credenciais ou tokens do Zabbix.
app.get('/api/config', (req, res) => {
  res.json({
    refreshInterval: REFRESH_INTERVAL,
    zabbixConfigured: zabbix.isConfigured(),
  });
});

app.use('/api', apiRouter);

app.use(express.static(path.join(__dirname, '..', 'public')));

// Qualquer erro não tratado cai aqui — a aplicação nunca deve travar por
// causa de uma falha de integração com o Zabbix.
app.use((err, req, res, next) => {
  // eslint-disable-next-line no-console
  console.error('Erro não tratado:', err.message);
  res.status(500).json({ status: 'error', message: 'Erro interno no servidor.' });
});

app.listen(PORT, () => {
  // eslint-disable-next-line no-console
  console.log(`NOC Incident Dashboard rodando na porta ${PORT}`);
  if (!zabbix.isConfigured()) {
    // eslint-disable-next-line no-console
    console.warn(
      'Aviso: integração com o Zabbix ainda não configurada (ZABBIX_URL / ZABBIX_USERNAME / ZABBIX_PASSWORD).'
    );
  }
});

process.on('unhandledRejection', (reason) => {
  // eslint-disable-next-line no-console
  console.error('Rejeição de Promise não tratada:', reason);
});
