'use strict';

/**
 * Módulo de integração com o Zabbix.
 *
 * Responsabilidades:
 *  - Autenticar no Zabbix via API JSON-RPC e manter o token em memória
 *    (reautenticando somente quando necessário).
 *  - Consultar problemas ativos (incidentes) e hosts relacionados.
 *  - Transformar os dados brutos do Zabbix em "incidentes operacionais"
 *    prontos para o NOC (classificação, severidade, duração etc.).
 *
 * Nenhum dado é persistido em banco de dados. É mantido apenas um cache
 * temporário em memória (TTL curto) para evitar chamadas redundantes à
 * API do Zabbix quando há múltiplas requisições simultâneas do frontend.
 */

const CONFIG = {
  url: process.env.ZABBIX_URL || '',
  webUrl: (process.env.ZABBIX_WEB_URL || '').replace(/\/+$/, ''),
  username: process.env.ZABBIX_USERNAME || '',
  password: process.env.ZABBIX_PASSWORD || '',
  // Timeout para chamadas HTTP à API do Zabbix.
  requestTimeoutMs: 10000,
  // TTL do cache em memória dos incidentes (protege contra rajadas de
  // requisições simultâneas do frontend/múltiplas abas).
  cacheTtlMs: 5000,
};

function isConfigured() {
  return Boolean(CONFIG.url && CONFIG.username && CONFIG.password);
}

// ---------------------------------------------------------------------------
// Estado interno (somente em memória)
// ---------------------------------------------------------------------------

let authToken = null;
let authTokenParamName = null; // 'username' (Zabbix >= 5.4) ou 'user' (versões antigas)
let rpcId = 1;

let incidentsCache = { data: null, expiresAt: 0 };
let lastZabbixStatus = { connected: false, checkedAt: 0, error: null };

// ---------------------------------------------------------------------------
// Chamada JSON-RPC de baixo nível
// ---------------------------------------------------------------------------

async function rpcCall(method, params, token) {
  if (!CONFIG.url) {
    throw new ZabbixError('ZABBIX_URL não configurada', 'NOT_CONFIGURED');
  }

  const body = {
    jsonrpc: '2.0',
    method,
    params: params || {},
    id: rpcId++,
  };
  if (token) {
    body.auth = token;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), CONFIG.requestTimeoutMs);

  let response;
  try {
    response = await fetch(CONFIG.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json-rpc',
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (err) {
    if (err.name === 'AbortError') {
      throw new ZabbixError(`Timeout ao chamar o método "${method}" do Zabbix`, 'TIMEOUT');
    }
    throw new ZabbixError(`Falha de conexão com o Zabbix: ${err.message}`, 'CONNECTION_ERROR');
  } finally {
    clearTimeout(timeout);
  }

  if (!response.ok) {
    throw new ZabbixError(
      `Zabbix respondeu com HTTP ${response.status}`,
      'HTTP_ERROR'
    );
  }

  let json;
  try {
    json = await response.json();
  } catch (err) {
    throw new ZabbixError('Resposta inválida (não é um JSON válido) recebida do Zabbix', 'INVALID_RESPONSE');
  }

  if (json.error) {
    const message = json.error.data || json.error.message || 'Erro desconhecido na API do Zabbix';
    const err = new ZabbixError(message, 'API_ERROR');
    err.rpcError = json.error;
    throw err;
  }

  return json.result;
}

class ZabbixError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'ZabbixError';
    this.code = code || 'UNKNOWN';
  }
}

function isSessionError(err) {
  if (!err || !err.rpcError) return false;
  const msg = String(err.rpcError.data || err.rpcError.message || '').toLowerCase();
  return (
    msg.includes('session terminated') ||
    msg.includes('re-login') ||
    msg.includes('not authorised') ||
    msg.includes('not authorized')
  );
}

function isUnsupportedParamError(err) {
  if (!err || !err.rpcError) return false;
  const msg = String(err.rpcError.data || err.rpcError.message || '').toLowerCase();
  return msg.includes('invalid parameter') || msg.includes('unexpected parameter');
}

// ---------------------------------------------------------------------------
// Autenticação
// ---------------------------------------------------------------------------

async function login() {
  if (!isConfigured()) {
    throw new ZabbixError(
      'Integração com o Zabbix ainda não foi configurada (ZABBIX_URL / ZABBIX_USERNAME / ZABBIX_PASSWORD ausentes).',
      'NOT_CONFIGURED'
    );
  }

  // A partir do Zabbix 5.4 o parâmetro "user" foi renomeado para "username".
  // Tentamos primeiro o nome novo e, se a API reclamar do parâmetro,
  // tentamos o nome antigo — sem exigir que o operador saiba a versão.
  const attempts = authTokenParamName ? [authTokenParamName] : ['username', 'user'];

  let lastError = null;
  for (const paramName of attempts) {
    try {
      const token = await rpcCall('user.login', {
        [paramName]: CONFIG.username,
        password: CONFIG.password,
      });
      authToken = token;
      authTokenParamName = paramName;
      return token;
    } catch (err) {
      lastError = err;
      if (!isUnsupportedParamError(err)) {
        break;
      }
    }
  }

  authToken = null;
  if (lastError && lastError.code === 'API_ERROR') {
    throw new ZabbixError(`Falha na autenticação com o Zabbix: ${lastError.message}`, 'AUTH_ERROR');
  }
  throw lastError || new ZabbixError('Falha desconhecida na autenticação com o Zabbix', 'AUTH_ERROR');
}

/**
 * Executa uma chamada autenticada, reaproveitando o token em memória.
 * Se o token estiver ausente/expirado, reautentica e tenta novamente
 * (apenas uma vez), evitando login desnecessário a cada requisição.
 */
async function authedCall(method, params) {
  if (!authToken) {
    await login();
  }

  try {
    return await rpcCall(method, params, authToken);
  } catch (err) {
    if (isSessionError(err)) {
      authToken = null;
      await login();
      return await rpcCall(method, params, authToken);
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Consulta de dados (problemas + hosts) em poucas chamadas
// ---------------------------------------------------------------------------

async function fetchRawProblems() {
  // Uma única chamada retorna todos os problemas ativos, já com tags e
  // reconhecimentos incluídos — evita N chamadas adicionais por incidente.
  return authedCall('problem.get', {
    output: 'extend',
    selectTags: 'extend',
    selectAcknowledges: 'extend',
    selectSuppressionData: 'extend',
    recent: false,
    sortfield: ['eventid'],
    sortorder: 'DESC',
  });
}

async function fetchHostsByIds(hostIds) {
  if (!hostIds.length) return [];
  const params = {
    output: ['hostid', 'host', 'name', 'status'],
    hostids: hostIds,
    selectHostGroups: 'extend',
  };
  try {
    return await authedCall('host.get', params);
  } catch (err) {
    // Compatibilidade com versões do Zabbix onde "selectHostGroups" ainda
    // não existe (usa-se "selectGroups").
    if (isUnsupportedParamError(err)) {
      const fallbackParams = {
        output: ['hostid', 'host', 'name', 'status'],
        hostids: hostIds,
        selectGroups: 'extend',
      };
      const hosts = await authedCall('host.get', fallbackParams);
      return hosts.map((h) => ({ ...h, hostgroups: h.groups }));
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Severidade
// ---------------------------------------------------------------------------

const SEVERITY_MAP = {
  5: { key: 'disaster', label: 'DISASTER', order: 1 },
  4: { key: 'high', label: 'HIGH', order: 2 },
  3: { key: 'average', label: 'AVERAGE', order: 3 },
  2: { key: 'warning', label: 'WARNING', order: 4 },
  1: { key: 'information', label: 'INFORMATION', order: 5 },
  0: { key: 'not_classified', label: 'NÃO CLASSIFICADO', order: 6 },
};

function resolveSeverity(rawSeverity) {
  const n = Number(rawSeverity);
  return SEVERITY_MAP[n] || SEVERITY_MAP[0];
}

// ---------------------------------------------------------------------------
// Classificação operacional (categoria) — baseada apenas em dados reais
// disponíveis via API (tags, nome da trigger, nome do host, grupo do host).
// Nunca inventa informação: quando nada bate, cai em "OUTROS".
// ---------------------------------------------------------------------------

const CATEGORY_RULES = [
  { category: 'ENERGIA', keywords: ['energia', 'power', 'ups', 'nobreak', 'battery', 'bateria', 'voltage', 'voltagem', 'fonte'] },
  { category: 'BATERIA', keywords: ['battery', 'bateria'] },
  { category: 'TEMPERATURA', keywords: ['temperature', 'temperatura', 'overheat', 'aquecimento', 'fan', 'ventoinha', 'cooling'] },
  { category: 'LINK', keywords: ['link', 'interface', 'wan', 'lan', 'porta', 'port down', 'enlace'] },
  { category: 'REDE', keywords: ['network', 'rede', 'switch', 'router', 'roteador', 'bgp', 'ospf', 'packet loss', 'perda de pacote', 'latency', 'latência'] },
  { category: 'STORAGE', keywords: ['storage', 'disk', 'disco', 'volume', 'raid', 'filesystem', 'espaço em disco'] },
  { category: 'BANCO DE DADOS', keywords: ['database', 'banco de dados', 'mysql', 'postgres', 'postgresql', 'oracle', 'mongodb', 'sql server', 'mssql', 'db2'] },
  { category: 'APLICAÇÃO', keywords: ['application', 'aplicação', 'aplicacao', 'service', 'serviço', 'servico', 'http', 'api', 'web server', 'app'] },
  { category: 'SEGURANÇA', keywords: ['security', 'segurança', 'seguranca', 'firewall', 'intrusion', 'ataque', 'attack', 'ddos', 'malware'] },
  { category: 'SERVIDOR', keywords: ['server', 'servidor', 'cpu', 'memory', 'memória', 'memoria', 'host down', 'agent', 'unreachable', 'sistema operacional'] },
  { category: 'MONITORAMENTO', keywords: ['zabbix', 'agent unavailable', 'monitoring', 'monitoramento', 'no data', 'sem dados'] },
  { category: 'INDISPONIBILIDADE', keywords: ['down', 'unavailable', 'indisponível', 'indisponivel', 'unreachable', 'offline', 'not available'] },
];

function matchCategoryInText(text) {
  const haystack = String(text || '').toLowerCase();
  if (!haystack) return null;
  for (const rule of CATEGORY_RULES) {
    if (rule.keywords.some((kw) => haystack.includes(kw))) {
      return rule.category;
    }
  }
  return null;
}

function classifyCategory({ tags, triggerName, hostName, groupNames }) {
  // Tags explícitas de categoria (ex.: tag "category"/"categoria" com valor
  // já correspondendo a uma classificação) têm prioridade máxima.
  for (const tag of tags || []) {
    const tagName = String(tag.tag || '').toLowerCase();
    if (tagName === 'category' || tagName === 'categoria' || tagName === 'class' || tagName === 'classe') {
      const val = String(tag.value || '').toUpperCase().trim();
      if (val) return val;
    }
  }

  // Demais sinais são avaliados em ordem de especificidade: as tags do
  // problema (o dado mais específico disponível) são checadas por completo
  // antes do nome da trigger, que por sua vez vem antes do host, que vem
  // antes do grupo do host (o sinal mais genérico). Isso evita que um nome
  // de grupo genérico (ex.: "Rede") sobreponha um sinal mais específico
  // (ex.: uma tag "storage:disk") apenas por aparecer em uma lista de
  // palavras-chave combinada.
  const tagsText = (tags || []).map((t) => `${t.tag || ''} ${t.value || ''}`).join(' ');
  const sources = [tagsText, triggerName, hostName, ...(groupNames || [])];

  for (const source of sources) {
    const match = matchCategoryInText(source);
    if (match) return match;
  }

  return 'OUTROS';
}

// ---------------------------------------------------------------------------
// Estados operacionais — somente os que podem ser derivados diretamente da
// API do Zabbix. Nenhum workflow próprio de NOC é inventado nesta versão.
// ---------------------------------------------------------------------------

function resolveOperationalState({ acknowledged, severityOrder }) {
  // Dados realmente disponíveis via API do Zabbix nesta primeira versão:
  //   - se o problema existe em problem.get -> está ativo (não resolvido)
  //   - se foi reconhecido (acknowledged) ou não
  //   - a severidade, usada para sinalizar estado "CRÍTICO"
  // "EM ATENDIMENTO" e "RESOLVIDO" dependem de um workflow próprio de NOC
  // que ainda não existe — não são inventados aqui. A arquitetura fica
  // preparada para, no futuro, incorporar esse workflow (ex.: tabela própria
  // de estados por problema, sem depender de banco de dados nesta fase).
  if (severityOrder <= 2) {
    return acknowledged ? 'RECONHECIDO' : 'CRÍTICO';
  }
  return acknowledged ? 'RECONHECIDO' : 'NOVO';
}

// ---------------------------------------------------------------------------
// Montagem do incidente operacional
// ---------------------------------------------------------------------------

function formatDuration(startClockSeconds, nowMs) {
  const startMs = Number(startClockSeconds) * 1000;
  let diffMs = Math.max(0, nowMs - startMs);

  const days = Math.floor(diffMs / (24 * 3600 * 1000));
  diffMs -= days * 24 * 3600 * 1000;
  const hours = Math.floor(diffMs / (3600 * 1000));
  diffMs -= hours * 3600 * 1000;
  const minutes = Math.floor(diffMs / (60 * 1000));

  const parts = [];
  if (days > 0) parts.push(`${days}d`);
  parts.push(`${String(hours).padStart(2, '0')}h`);
  parts.push(`${String(minutes).padStart(2, '0')}m`);
  return parts.join(' ');
}

function buildProblemUrl(problem) {
  if (!CONFIG.webUrl) return null;
  const eventId = problem.eventid;
  const triggerId = problem.objectid;
  return `${CONFIG.webUrl}/tr_events.php?triggerid=${encodeURIComponent(triggerId)}&eventid=${encodeURIComponent(eventId)}`;
}

function buildIncidents(rawProblems, rawHosts) {
  const now = Date.now();

  const hostsById = new Map();
  for (const h of rawHosts) {
    hostsById.set(h.hostid, h);
  }

  return rawProblems.map((problem) => {
    // problem.hosts nem sempre vem preenchido dependendo da versão/params;
    // por isso resolvemos o host separadamente via host.get.
    const hostRef = (problem.hosts && problem.hosts[0]) || null;
    const hostId = hostRef ? hostRef.hostid : null;
    const host = hostId ? hostsById.get(hostId) : null;

    const hostName = (host && (host.name || host.host)) || (hostRef && hostRef.name) || 'Host desconhecido';
    const groups = (host && (host.hostgroups || host.groups)) || [];
    const groupNames = groups.map((g) => g.name).filter(Boolean);

    const severity = resolveSeverity(problem.severity);
    const tags = Array.isArray(problem.tags) ? problem.tags : [];
    const acknowledged = String(problem.acknowledged) === '1';

    const category = classifyCategory({
      tags,
      triggerName: problem.name,
      hostName,
      groupNames,
    });

    const state = resolveOperationalState({ acknowledged, severityOrder: severity.order });

    const acknowledges = Array.isArray(problem.acknowledges) ? problem.acknowledges : [];
    const lastAckClock = acknowledges.length
      ? Math.max(...acknowledges.map((a) => Number(a.clock) || 0))
      : null;
    const lastUpdateClock = lastAckClock
      ? Math.max(lastAckClock, Number(problem.clock))
      : Number(problem.clock);

    return {
      problemId: problem.eventid,
      triggerId: problem.objectid,
      host: hostName,
      hostGroup: groupNames.length ? groupNames.join(', ') : 'Sem grupo',
      incident: problem.name || 'Problema sem nome',
      trigger: problem.name || 'Problema sem nome',
      severity: severity.label,
      severityKey: severity.key,
      severityOrder: severity.order,
      category,
      status: problem.suppressed === '1' ? 'SUPRIMIDO' : 'ATIVO',
      state,
      startTime: new Date(Number(problem.clock) * 1000).toISOString(),
      startTimestamp: Number(problem.clock),
      duration: formatDuration(problem.clock, now),
      durationMs: now - Number(problem.clock) * 1000,
      acknowledged,
      tags: tags.map((t) => ({ tag: t.tag, value: t.value })),
      lastUpdate: new Date(lastUpdateClock * 1000).toISOString(),
      zabbixUrl: buildProblemUrl(problem),
    };
  });
}

// ---------------------------------------------------------------------------
// Ordenação inteligente
//
// 1) Severidade (Disaster > High > Average > Warning > Information)
// 2) Dentro da mesma severidade:
//      a) não reconhecidos antes de reconhecidos
//      b) maior duração primeiro
//      c) mais antigos primeiro (em caso de empate residual)
// ---------------------------------------------------------------------------

function sortIncidents(incidents) {
  return [...incidents].sort((a, b) => {
    if (a.severityOrder !== b.severityOrder) return a.severityOrder - b.severityOrder;
    if (a.acknowledged !== b.acknowledged) return a.acknowledged ? 1 : -1;
    if (a.durationMs !== b.durationMs) return b.durationMs - a.durationMs;
    return a.startTimestamp - b.startTimestamp;
  });
}

// ---------------------------------------------------------------------------
// API pública do módulo
// ---------------------------------------------------------------------------

async function getIncidents({ useCache = true } = {}) {
  if (!isConfigured()) {
    const err = new ZabbixError(
      'Integração com o Zabbix ainda não foi configurada. Defina ZABBIX_URL, ZABBIX_USERNAME e ZABBIX_PASSWORD.',
      'NOT_CONFIGURED'
    );
    throw err;
  }

  const now = Date.now();
  if (useCache && incidentsCache.data && incidentsCache.expiresAt > now) {
    return incidentsCache.data;
  }

  const rawProblems = await fetchRawProblems();

  const hostIds = [
    ...new Set(
      rawProblems
        .map((p) => (p.hosts && p.hosts[0] && p.hosts[0].hostid) || null)
        .filter(Boolean)
    ),
  ];

  const rawHosts = await fetchHostsByIds(hostIds);
  const incidents = sortIncidents(buildIncidents(rawProblems, rawHosts));

  incidentsCache = { data: incidents, expiresAt: now + CONFIG.cacheTtlMs };
  lastZabbixStatus = { connected: true, checkedAt: now, error: null };

  return incidents;
}

async function checkConnection() {
  if (!isConfigured()) {
    lastZabbixStatus = { connected: false, checkedAt: Date.now(), error: 'NOT_CONFIGURED' };
    return lastZabbixStatus;
  }
  try {
    // Primeiro confirma que o servidor Zabbix está acessível (não exige
    // autenticação) e, em seguida, garante que as credenciais configuradas
    // realmente autenticam — assim "ONLINE" também reflete credenciais
    // inválidas, e não apenas o servidor estar de pé.
    await rpcCall('apiinfo.version', {});
    if (!authToken) {
      await login();
    }
    lastZabbixStatus = { connected: true, checkedAt: Date.now(), error: null };
  } catch (err) {
    lastZabbixStatus = { connected: false, checkedAt: Date.now(), error: err.code || 'ERROR' };
  }
  return lastZabbixStatus;
}

function getLastKnownStatus() {
  return lastZabbixStatus;
}

function buildHostsSummary(incidents) {
  const hostMap = new Map();
  for (const incident of incidents) {
    const key = incident.host;
    if (!hostMap.has(key)) {
      hostMap.set(key, { host: key, hostGroup: incident.hostGroup, incidentCount: 0 });
    }
    hostMap.get(key).incidentCount += 1;
  }
  return [...hostMap.values()].sort((a, b) => b.incidentCount - a.incidentCount);
}

function buildSummary(incidents) {
  const total = incidents.length;
  const bySeverity = { disaster: 0, high: 0, average: 0, warning: 0, information: 0, not_classified: 0 };
  const byCategory = new Map();
  let acknowledged = 0;
  let unacknowledged = 0;
  let oldest = null;
  let longestDuration = null;
  const hostsAffected = new Set();

  for (const incident of incidents) {
    bySeverity[incident.severityKey] = (bySeverity[incident.severityKey] || 0) + 1;
    byCategory.set(incident.category, (byCategory.get(incident.category) || 0) + 1);
    if (incident.acknowledged) acknowledged += 1;
    else unacknowledged += 1;
    hostsAffected.add(incident.host);

    if (!oldest || incident.startTimestamp < oldest.startTimestamp) oldest = incident;
    if (!longestDuration || incident.durationMs > longestDuration.durationMs) longestDuration = incident;
  }

  const critical = incidents.filter((i) => i.severityKey === 'disaster' || i.severityKey === 'high').length;

  const topCategories = [...byCategory.entries()]
    .map(([category, count]) => ({ category, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 5);

  return {
    totalIncidents: total,
    criticalIncidents: critical,
    unacknowledgedIncidents: unacknowledged,
    acknowledgedIncidents: acknowledged,
    oldestIncident: oldest
      ? { problemId: oldest.problemId, host: oldest.host, incident: oldest.incident, startTime: oldest.startTime, duration: oldest.duration }
      : null,
    longestDuration: longestDuration
      ? { problemId: longestDuration.problemId, host: longestDuration.host, incident: longestDuration.incident, duration: longestDuration.duration }
      : null,
    hostsAffected: hostsAffected.size,
    bySeverity,
    topHosts: buildHostsSummary(incidents).slice(0, 5),
    topCategories,
  };
}

module.exports = {
  isConfigured,
  getIncidents,
  checkConnection,
  getLastKnownStatus,
  buildSummary,
  buildHostsSummary,
  ZabbixError,
  CONFIG,
};
