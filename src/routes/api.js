'use strict';

const express = require('express');
const zabbix = require('../zabbix');

const router = express.Router();

/**
 * Helper para responder de forma uniforme quando o Zabbix está
 * indisponível, sem nunca travar a aplicação e sem expor detalhes
 * sensíveis (credenciais, tokens etc.) ao cliente.
 */
function handleZabbixError(res, err, fallbackPayload) {
  const notConfigured = err && err.code === 'NOT_CONFIGURED';

  const payload = {
    ...fallbackPayload,
    zabbix: notConfigured ? 'not_configured' : 'disconnected',
    error: notConfigured
      ? 'A integração com o Zabbix ainda não foi configurada. Defina ZABBIX_URL, ZABBIX_USERNAME e ZABBIX_PASSWORD.'
      : 'Não foi possível obter dados do Zabbix no momento.',
  };

  // Nunca expor mensagens internas de RPC, stack traces ou credenciais.
  const status = notConfigured ? 200 : 502;
  res.status(status).json(payload);
}

// GET /api/health
router.get('/health', async (req, res) => {
  const base = {
    service: 'noc-incident-dashboard',
    timestamp: new Date().toISOString(),
  };

  if (!zabbix.isConfigured()) {
    return res.json({
      ...base,
      status: 'degraded',
      zabbix: 'not_configured',
    });
  }

  const status = await zabbix.checkConnection();

  if (!status.connected) {
    return res.status(200).json({
      ...base,
      status: 'degraded',
      zabbix: 'disconnected',
    });
  }

  res.json({
    ...base,
    status: 'ok',
    zabbix: 'connected',
  });
});

// GET /api/incidents
router.get('/incidents', async (req, res) => {
  try {
    const incidents = await zabbix.getIncidents();
    res.json({
      zabbix: 'connected',
      count: incidents.length,
      timestamp: new Date().toISOString(),
      incidents,
    });
  } catch (err) {
    handleZabbixError(res, err, {
      count: 0,
      timestamp: new Date().toISOString(),
      incidents: [],
    });
  }
});

// GET /api/summary
router.get('/summary', async (req, res) => {
  try {
    const incidents = await zabbix.getIncidents();
    const summary = zabbix.buildSummary(incidents);
    res.json({
      zabbix: 'connected',
      timestamp: new Date().toISOString(),
      summary,
    });
  } catch (err) {
    handleZabbixError(res, err, {
      timestamp: new Date().toISOString(),
      summary: null,
    });
  }
});

// GET /api/hosts
router.get('/hosts', async (req, res) => {
  try {
    const incidents = await zabbix.getIncidents();
    const hosts = zabbix.buildHostsSummary(incidents);
    res.json({
      zabbix: 'connected',
      timestamp: new Date().toISOString(),
      hosts,
    });
  } catch (err) {
    handleZabbixError(res, err, {
      timestamp: new Date().toISOString(),
      hosts: [],
    });
  }
});

module.exports = router;
