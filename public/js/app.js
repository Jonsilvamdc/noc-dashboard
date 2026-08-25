'use strict';

/**
 * NOC Incident Dashboard — frontend em JavaScript puro.
 *
 * O frontend NUNCA acessa a API do Zabbix diretamente: todos os dados vêm
 * do backend Node.js/Express (endpoints /api/incidents, /api/summary,
 * /api/hosts, /api/health, /api/config).
 */

(function () {
  const state = {
    incidents: [],
    summary: null,
    refreshInterval: 30000,
    zabbixConfigured: true,
    quickFilter: 'all',
    search: '',
    filters: {
      severity: '',
      host: '',
      group: '',
      category: '',
      status: '',
      ack: '',
      duration: 0,
    },
    activeCard: null,
    timer: null,
  };

  const SEVERITY_ORDER = { disaster: 1, high: 2, average: 3, warning: 4, information: 5, not_classified: 6 };
  const SEVERITY_CLASS = {
    disaster: 'badge-disaster',
    high: 'badge-high',
    average: 'badge-average',
    warning: 'badge-warning',
    information: 'badge-information',
    not_classified: 'badge-information',
  };

  function severityKeyFromLabel(label) {
    return String(label || '').toLowerCase().replace(/\s+/g, '_');
  }

  // -------------------------------------------------------------------
  // Utilidades de formatação
  // -------------------------------------------------------------------

  function formatDateTime(iso) {
    if (!iso) return '-';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '-';
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function escapeHtml(str) {
    return String(str || '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[c]));
  }

  // -------------------------------------------------------------------
  // Chamadas à API interna (backend)
  // -------------------------------------------------------------------

  async function fetchJson(url) {
    const res = await fetch(url);
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  }

  async function loadConfig() {
    try {
      const { data } = await fetchJson('/api/config');
      if (data.refreshInterval) state.refreshInterval = data.refreshInterval;
      state.zabbixConfigured = Boolean(data.zabbixConfigured);
      document.getElementById('configBanner').classList.toggle('hidden', state.zabbixConfigured);
    } catch (err) {
      // Se /api/config falhar, mantém os valores padrão.
    }
  }

  async function loadHealth() {
    try {
      const { data } = await fetchJson('/api/health');
      applyStatus(data.zabbix, data.status);
    } catch (err) {
      applyStatus('disconnected', 'degraded');
    }
  }

  async function loadIncidentsAndSummary() {
    const [incidentsRes, summaryRes] = await Promise.all([
      fetchJson('/api/incidents'),
      fetchJson('/api/summary'),
    ]);

    const zabbixState = incidentsRes.data.zabbix || 'disconnected';
    applyStatus(zabbixState);

    if (zabbixState === 'connected') {
      state.incidents = incidentsRes.data.incidents || [];
      state.summary = summaryRes.data.summary || null;
      document.getElementById('offlineState').classList.add('hidden');
    } else if (zabbixState === 'not_configured') {
      state.incidents = [];
      state.summary = null;
    } else {
      state.incidents = [];
      state.summary = null;
      const offlineState = document.getElementById('offlineState');
      offlineState.classList.remove('hidden');
      document.getElementById('offlineMessage').textContent =
        incidentsRes.data.error || 'Não foi possível conectar ao servidor Zabbix.';
    }

    document.getElementById('lastUpdate').textContent = formatDateTime(new Date().toISOString());
    populateFilterOptions();
    render();
  }

  function applyStatus(zabbix, healthStatus) {
    const dot = document.getElementById('statusDot');
    const text = document.getElementById('statusText');
    dot.classList.remove('online', 'offline', 'degraded');

    if (zabbix === 'connected') {
      dot.classList.add('online');
      text.textContent = 'Zabbix: ONLINE';
    } else if (zabbix === 'not_configured') {
      dot.classList.add('degraded');
      text.textContent = 'Zabbix: NÃO CONFIGURADO';
    } else {
      dot.classList.add('offline');
      text.textContent = 'Zabbix: OFFLINE';
    }
  }

  // -------------------------------------------------------------------
  // Filtros
  // -------------------------------------------------------------------

  function populateFilterOptions() {
    const hostSelect = document.getElementById('filterHost');
    const groupSelect = document.getElementById('filterGroup');
    const categorySelect = document.getElementById('filterCategory');

    const hosts = [...new Set(state.incidents.map((i) => i.host))].sort();
    const groups = [...new Set(state.incidents.map((i) => i.hostGroup))].sort();
    const categories = [...new Set(state.incidents.map((i) => i.category))].sort();

    fillSelect(hostSelect, hosts, state.filters.host);
    fillSelect(groupSelect, groups, state.filters.group);
    fillSelect(categorySelect, categories, state.filters.category);
  }

  function fillSelect(select, values, currentValue) {
    const placeholder = select.options[0];
    select.innerHTML = '';
    select.appendChild(placeholder);
    for (const v of values) {
      const opt = document.createElement('option');
      opt.value = v;
      opt.textContent = v;
      select.appendChild(opt);
    }
    select.value = currentValue || '';
  }

  function matchesQuickFilter(incident) {
    switch (state.quickFilter) {
      case 'critical':
        return incident.severityKey === 'disaster' || incident.severityKey === 'high';
      case 'unacknowledged':
        return !incident.acknowledged;
      case 'oldest':
        return true; // ordenação cuida disso; filtro apenas reordena
      default:
        return true;
    }
  }

  function matchesAdvancedFilters(incident) {
    const f = state.filters;
    if (f.severity && incident.severityKey !== f.severity) return false;
    if (f.host && incident.host !== f.host) return false;
    if (f.group && incident.hostGroup !== f.group) return false;
    if (f.category && incident.category !== f.category) return false;
    if (f.status && incident.status !== f.status) return false;
    if (f.ack !== '' && String(incident.acknowledged ? 1 : 0) !== f.ack) return false;
    if (f.duration && incident.durationMs < f.duration * 60 * 1000) return false;
    return true;
  }

  function matchesSearch(incident) {
    if (!state.search) return true;
    const q = state.search.toLowerCase();
    const haystack = [
      incident.host,
      incident.incident,
      incident.trigger,
      incident.category,
      ...(incident.tags || []).map((t) => `${t.tag} ${t.value}`),
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(q);
  }

  function getFilteredIncidents() {
    let list = state.incidents.filter(
      (i) => matchesQuickFilter(i) && matchesAdvancedFilters(i) && matchesSearch(i)
    );

    if (state.quickFilter === 'oldest') {
      list = [...list].sort((a, b) => a.startTimestamp - b.startTimestamp);
    }

    return list;
  }

  // -------------------------------------------------------------------
  // Renderização
  // -------------------------------------------------------------------

  function render() {
    renderCards();
    renderCriticalPanel();
    renderLongestPanel();
    renderTable();
    renderOperationalSummary();
  }

  function renderCards() {
    const incidents = state.incidents;
    const total = incidents.length;
    const bySeverity = { disaster: 0, high: 0, average: 0, warning: 0 };
    let ack = 0;
    let unack = 0;

    for (const i of incidents) {
      if (bySeverity[i.severityKey] !== undefined) bySeverity[i.severityKey] += 1;
      if (i.acknowledged) ack += 1;
      else unack += 1;
    }

    document.getElementById('cardTotal').textContent = total;
    document.getElementById('cardDisaster').textContent = bySeverity.disaster;
    document.getElementById('cardHigh').textContent = bySeverity.high;
    document.getElementById('cardAverage').textContent = bySeverity.average;
    document.getElementById('cardWarning').textContent = bySeverity.warning;
    document.getElementById('cardAck').textContent = ack;
    document.getElementById('cardUnack').textContent = unack;

    document.querySelectorAll('.card').forEach((card) => {
      card.classList.toggle('active', card.dataset.card === state.activeCard);
    });
  }

  function severityBadge(incident) {
    const cls = SEVERITY_CLASS[incident.severityKey] || 'badge-information';
    return `<span class="badge-severity ${cls}">${escapeHtml(incident.severity)}</span>`;
  }

  function ackBadge(incident) {
    return incident.acknowledged
      ? '<span class="badge-ack yes">Reconhecido</span>'
      : '<span class="badge-ack no">Não reconhecido</span>';
  }

  function renderCriticalPanel() {
    const container = document.getElementById('criticalList');
    const critical = state.incidents
      .filter((i) => i.severityKey === 'disaster' || i.severityKey === 'high')
      .sort((a, b) => a.startTimestamp - b.startTimestamp);

    if (!critical.length) {
      container.innerHTML = '<div class="critical-empty">Nenhum incidente crítico (Disaster/High) no momento.</div>';
      return;
    }

    container.innerHTML = critical
      .map(
        (i) => `
      <div class="critical-item ${i.severityKey === 'high' ? 'sev-high' : ''}" data-problem-id="${escapeHtml(i.problemId)}">
        <div class="ci-host">${escapeHtml(i.host)}</div>
        <div class="ci-name">${escapeHtml(i.incident)}</div>
        <div class="ci-meta">
          <span>${escapeHtml(i.severity)}</span>
          <span>${escapeHtml(i.duration)}</span>
          <span>${i.acknowledged ? 'Reconhecido' : 'Não reconhecido'}</span>
        </div>
      </div>`
      )
      .join('');

    attachRowHandlers(container, '.critical-item');
  }

  function renderLongestPanel() {
    const list = document.getElementById('longestList');
    const longest = [...state.incidents].sort((a, b) => b.durationMs - a.durationMs).slice(0, 5);

    if (!longest.length) {
      list.innerHTML = '<li class="longest-empty">Nenhum incidente ativo.</li>';
      return;
    }

    list.innerHTML = longest
      .map(
        (i, idx) => `
      <li class="longest-item" data-problem-id="${escapeHtml(i.problemId)}">
        <span class="longest-rank">${String(idx + 1).padStart(2, '0')}</span>
        <span class="longest-info">
          <div class="li-host">${escapeHtml(i.host)}</div>
          <div class="li-name">${escapeHtml(i.incident)} · ${escapeHtml(i.severity)}</div>
        </span>
        <span class="longest-duration">${escapeHtml(i.duration)}</span>
      </li>`
      )
      .join('');

    attachRowHandlers(list, '.longest-item');
  }

  function renderTable() {
    const tbody = document.getElementById('incidentsBody');
    const emptyState = document.getElementById('emptyState');
    const offlineState = document.getElementById('offlineState');
    const filtered = getFilteredIncidents();

    document.getElementById('tableCount').textContent = `(${filtered.length})`;

    const zabbixOffline = !offlineState.classList.contains('hidden');

    if (!zabbixOffline && state.incidents.length === 0) {
      emptyState.classList.remove('hidden');
    } else {
      emptyState.classList.add('hidden');
    }

    if (zabbixOffline) {
      tbody.innerHTML = '';
      return;
    }

    if (!filtered.length) {
      tbody.innerHTML = state.incidents.length
        ? '<tr class="row-no-results"><td colspan="8">Nenhum incidente corresponde aos filtros aplicados.</td></tr>'
        : '';
      return;
    }

    tbody.innerHTML = filtered
      .map((i) => {
        const rowClass = i.severityKey === 'disaster' ? 'row-disaster' : i.severityKey === 'high' ? 'row-high' : '';
        return `
      <tr class="${rowClass}" data-problem-id="${escapeHtml(i.problemId)}">
        <td>${severityBadge(i)}</td>
        <td class="col-incident">${escapeHtml(i.incident)}</td>
        <td class="col-host">${escapeHtml(i.host)}</td>
        <td>${escapeHtml(i.category)}</td>
        <td>${formatDateTime(i.startTime)}</td>
        <td>${escapeHtml(i.duration)}</td>
        <td>${escapeHtml(i.status)}</td>
        <td>${ackBadge(i)}</td>
      </tr>`;
      })
      .join('');

    attachRowHandlers(tbody, 'tr');
  }

  function renderOperationalSummary() {
    const s = state.summary;
    if (!s) {
      ['opTotal', 'opCritical', 'opUnack', 'opHosts'].forEach((id) => {
        document.getElementById(id).textContent = '-';
      });
      document.getElementById('opOldest').textContent = '-';
      document.getElementById('opLongest').textContent = '-';
      document.getElementById('topHostsList').innerHTML = '';
      document.getElementById('topCategoriesList').innerHTML = '';
      document.getElementById('severityDistribution').innerHTML = '';
      return;
    }

    document.getElementById('opTotal').textContent = s.totalIncidents;
    document.getElementById('opCritical').textContent = s.criticalIncidents;
    document.getElementById('opUnack').textContent = s.unacknowledgedIncidents;
    document.getElementById('opHosts').textContent = s.hostsAffected;

    document.getElementById('opOldest').textContent = s.oldestIncident
      ? `${s.oldestIncident.host} — ${s.oldestIncident.incident} (${s.oldestIncident.duration})`
      : 'Nenhum';

    document.getElementById('opLongest').textContent = s.longestDuration
      ? `${s.longestDuration.host} — ${s.longestDuration.incident} (${s.longestDuration.duration})`
      : 'Nenhum';

    document.getElementById('topHostsList').innerHTML = (s.topHosts || [])
      .map((h) => `<li><span>${escapeHtml(h.host)}</span><span>${h.incidentCount}</span></li>`)
      .join('') || '<li><span>Sem dados</span></li>';

    document.getElementById('topCategoriesList').innerHTML = (s.topCategories || [])
      .map((c) => `<li><span>${escapeHtml(c.category)}</span><span>${c.count}</span></li>`)
      .join('') || '<li><span>Sem dados</span></li>';

    const severityLabels = { disaster: 'Disaster', high: 'High', average: 'Average', warning: 'Warning', information: 'Information', not_classified: 'Não classificado' };
    document.getElementById('severityDistribution').innerHTML = Object.entries(s.bySeverity || {})
      .filter(([, count]) => count > 0)
      .sort((a, b) => (SEVERITY_ORDER[a[0]] || 99) - (SEVERITY_ORDER[b[0]] || 99))
      .map(([key, count]) => `<li><span>${escapeHtml(severityLabels[key] || key)}</span><span>${count}</span></li>`)
      .join('') || '<li><span>Sem dados</span></li>';
  }

  // -------------------------------------------------------------------
  // Modal de detalhes
  // -------------------------------------------------------------------

  function attachRowHandlers(container, selector) {
    container.querySelectorAll(selector).forEach((el) => {
      el.addEventListener('click', () => {
        const problemId = el.dataset.problemId;
        const incident = state.incidents.find((i) => String(i.problemId) === String(problemId));
        if (incident) openModal(incident);
      });
    });
  }

  function openModal(incident) {
    document.getElementById('modalBody').innerHTML = `
      <div class="modal-row"><span class="mr-label">Host</span><span class="mr-value">${escapeHtml(incident.host)}</span></div>
      <div class="modal-row"><span class="mr-label">Grupo</span><span class="mr-value">${escapeHtml(incident.hostGroup)}</span></div>
      <div class="modal-row"><span class="mr-label">Trigger</span><span class="mr-value">${escapeHtml(incident.trigger)}</span></div>
      <div class="modal-row"><span class="mr-label">Severidade</span><span class="mr-value">${severityBadge(incident)}</span></div>
      <div class="modal-row"><span class="mr-label">Categoria</span><span class="mr-value">${escapeHtml(incident.category)}</span></div>
      <div class="modal-row"><span class="mr-label">Início</span><span class="mr-value">${formatDateTime(incident.startTime)}</span></div>
      <div class="modal-row"><span class="mr-label">Duração</span><span class="mr-value">${escapeHtml(incident.duration)}</span></div>
      <div class="modal-row"><span class="mr-label">Status</span><span class="mr-value">${escapeHtml(incident.status)} · ${escapeHtml(incident.state)}</span></div>
      <div class="modal-row"><span class="mr-label">Reconhecido</span><span class="mr-value">${ackBadge(incident)}</span></div>
      <div class="modal-row"><span class="mr-label">Tags</span><span class="mr-value modal-tags">${
        (incident.tags && incident.tags.length)
          ? incident.tags.map((t) => `<span class="tag-chip">${escapeHtml(t.tag)}${t.value ? ': ' + escapeHtml(t.value) : ''}</span>`).join('')
          : '<span class="tag-chip">Sem tags</span>'
      }</span></div>
      <div class="modal-row"><span class="mr-label">Problem ID</span><span class="mr-value">${escapeHtml(incident.problemId)}</span></div>
    `;

    const link = document.getElementById('modalZabbixLink');
    if (incident.zabbixUrl) {
      link.href = incident.zabbixUrl;
      link.classList.remove('disabled');
    } else {
      link.href = '#';
      link.classList.add('disabled');
    }

    document.getElementById('modalOverlay').classList.remove('hidden');
  }

  function closeModal() {
    document.getElementById('modalOverlay').classList.add('hidden');
  }

  // -------------------------------------------------------------------
  // Ligações de eventos (filtros, busca, cards, atualização)
  // -------------------------------------------------------------------

  function setupEvents() {
    document.getElementById('modalCloseBtn').addEventListener('click', closeModal);
    document.getElementById('modalOverlay').addEventListener('click', (e) => {
      if (e.target.id === 'modalOverlay') closeModal();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeModal();
    });

    document.getElementById('refreshBtn').addEventListener('click', () => refreshAll());

    document.querySelectorAll('#quickFilters .chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        state.quickFilter = chip.dataset.quick;
        document.querySelectorAll('#quickFilters .chip').forEach((c) => c.classList.remove('active'));
        chip.classList.add('active');
        state.activeCard = null;
        render();
      });
    });

    document.getElementById('searchInput').addEventListener('input', (e) => {
      state.search = e.target.value.trim();
      renderTable();
    });

    document.getElementById('summaryCards').addEventListener('click', (e) => {
      const card = e.target.closest('.card');
      if (!card) return;

      state.activeCard = state.activeCard === card.dataset.card ? null : card.dataset.card;

      // Reseta filtros rápidos/avançados relacionados a severidade/ack.
      state.filters.severity = '';
      state.filters.ack = '';
      state.quickFilter = 'all';
      document.querySelectorAll('#quickFilters .chip').forEach((c) => c.classList.remove('active'));
      document.querySelector('#quickFilters .chip[data-quick="all"]').classList.add('active');

      if (state.activeCard && card.dataset.filterSeverity) {
        state.filters.severity = card.dataset.filterSeverity;
      }
      if (state.activeCard && card.dataset.filterAck !== undefined) {
        state.filters.ack = card.dataset.filterAck;
      }

      document.getElementById('filterSeverity').value = state.filters.severity;
      document.getElementById('filterAck').value = state.filters.ack;

      render();
    });

    const filterIds = {
      filterSeverity: 'severity',
      filterHost: 'host',
      filterGroup: 'group',
      filterCategory: 'category',
      filterStatus: 'status',
      filterAck: 'ack',
      filterDuration: 'duration',
    };

    Object.entries(filterIds).forEach(([elId, key]) => {
      document.getElementById(elId).addEventListener('change', (e) => {
        state.filters[key] = key === 'duration' ? Number(e.target.value) : e.target.value;
        state.activeCard = null;
        renderTable();
        renderCards();
      });
    });

    document.getElementById('clearFiltersBtn').addEventListener('click', () => {
      state.filters = { severity: '', host: '', group: '', category: '', status: '', ack: '', duration: 0 };
      state.quickFilter = 'all';
      state.activeCard = null;
      state.search = '';
      document.getElementById('searchInput').value = '';
      Object.keys(filterIds).forEach((elId) => {
        document.getElementById(elId).value = elId === 'filterDuration' ? '0' : '';
      });
      document.querySelectorAll('#quickFilters .chip').forEach((c) => c.classList.remove('active'));
      document.querySelector('#quickFilters .chip[data-quick="all"]').classList.add('active');
      render();
    });
  }

  // -------------------------------------------------------------------
  // Ciclo de atualização automática
  // -------------------------------------------------------------------

  async function refreshAll() {
    await loadIncidentsAndSummary();
  }

  function scheduleAutoRefresh() {
    if (state.timer) clearInterval(state.timer);
    state.timer = setInterval(refreshAll, state.refreshInterval || 30000);
  }

  async function init() {
    setupEvents();
    await loadConfig();
    await loadHealth();
    await refreshAll();
    scheduleAutoRefresh();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
