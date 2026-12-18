// js/views/services.js — target services view.
import { _pageState, getPageSize, paginateRemote, paginateTable } from '../components/pagination.js';
import { on } from '../core/actions.js';
import { api } from '../core/api.js';
import { t } from '../core/i18n.js';
import { setCount } from '../core/motion.js';
import { emptyStateRow, esc, fmtTime, iconBtn, inboxStatusBadge, renderLoading, targetEl, toast } from '../core/util.js';
import { _isAdmin } from '../shell/session.js';
import { loadServiceDispatch } from './providers.js';
// ─── Services ───
let _allServices = [];
let _detailVersion = 0;
let _listVersion = 0;
let _selectedService = null;
let _returnFocus;
let _returnScroll = 0;

async function loadServices() {
  if (!_isAdmin) return;
  if (_selectedService !== null) return loadServiceDetail(_selectedService);
  const version = ++_listVersion;
  renderLoading('svc-list', 9);
  try {
    const data = await api('/services');
    if (version !== _listVersion) return;
    const s = data.summary || {};
    // Running totals are history, not something to act on, so none takes a colour.
    setCount(document.getElementById('svc-total'), s.totalServices ?? null);
    setCount(document.getElementById('svc-inboxes'), s.totalInboxes ?? null);
    setCount(document.getElementById('svc-failures'), s.totalFailures ?? null);
    setCount(document.getElementById('svc-discards'), s.totalDiscards ?? null);
    setCount(document.getElementById('svc-blocks'), s.totalBlocks ?? null);
    _allServices = data.services || [];
    filterServices();
  } catch (e) { if (version === _listVersion) toast(e.message, 'error'); }
}

function renderServiceList(rows) {
  document.getElementById('svc-list').innerHTML = rows.length ? rows.map(s => `
    <tr>
      <td>${targetEl(s.name)}</td>
      <td class="cell-end">${s.totalInboxes}</td>
      <td class="cell-end"><span class="tone-ok">${s.activeInboxes}</span></td>
      <td class="cell-end"><span class="${s.successCount > 0 ? 'tone-ok' : 'text-3'}">${s.successCount ?? 0}</span></td>
      <td class="cell-end"><span class="${s.failCount > 0 ? 'tone-bad' : 'text-3'}">${s.failCount}</span></td>
      <td class="cell-end"><span class="${(s.discardCount ?? 0) > 0 ? 'tone-warn' : 'text-3'}">${s.discardCount ?? 0}</span></td>
      <td class="cell-end"><span class="${s.blockCount > 0 ? 'tone-warn' : 'text-3'}">${s.blockCount}</span></td>
      <td class="time">${fmtTime(s.lastUsed, 'date')}</td>
      <td>${iconBtn('info', t('common.detail'), on('click', 'loadServiceDetail', s.name), 'blue')}</td>
    </tr>
  `).join('') : emptyStateRow(9, t('svc.empty'));
}

function filterServices() {
  const q = document.getElementById('svc-search').value.trim().toLowerCase();
  const [sortKey, direction] = (document.getElementById('svc-sort')?.value || 'lastUsed-desc').split('-');
  delete _pageState['svc'];
  const filtered = (q ? _allServices.filter(s => s.name.toLowerCase().includes(q)) : [..._allServices]).sort((a, b) => {
    const av = sortKey === 'name' ? a.name : sortKey === 'lastUsed' ? (a.lastUsed || '') : Number(a[sortKey] ?? 0);
    const bv = sortKey === 'name' ? b.name : sortKey === 'lastUsed' ? (b.lastUsed || '') : Number(b[sortKey] ?? 0);
    const result = typeof av === 'string' ? av.localeCompare(bv) : av - bv;
    return direction === 'asc' ? result : -result;
  });
  paginateTable('svc', filtered, renderServiceList, 'svc-pager');
}

function closeServiceDetail() {
  if (_selectedService === null) return false;
  _detailVersion++;
  _selectedService = null;
  document.getElementById('v-services').classList.remove('detail-mode');
  const area = document.getElementById('svc-detail-area');
  area.hidden = true;
  area.innerHTML = '';
  document.getElementById('svc-list-panel').hidden = false;
  document.querySelector('.main').scrollTop = _returnScroll;
  (_returnFocus?.isConnected ? _returnFocus : document.getElementById('svc-search')).focus({ preventScroll: true });
  return false;
}

function renderDetailRows(id, rows, emptyKey, renderRow, columns) {
  const el = document.getElementById(id);
  if (el) el.innerHTML = rows.length ? rows.map(renderRow).join('') : emptyStateRow(columns, t(emptyKey));
}

async function loadServiceDetail(name) {
  if (!_isAdmin) return;
  const version = ++_detailVersion;
  const area = document.getElementById('svc-detail-area');
  const main = document.querySelector('.main');
  if (_selectedService === null) {
    _returnFocus = document.activeElement;
    _returnScroll = main.scrollTop;
  }
  _selectedService = name;
  document.getElementById('v-services').classList.add('detail-mode');
  document.getElementById('svc-back').focus({ preventScroll: true });
  main.scrollTop = 0;
  document.getElementById('svc-list-panel').hidden = true;
  area.hidden = false;
  area.innerHTML = '<div class="svc-loading">' + (t('common.loading') || 'Loading...') + '</div>';
  try {
    const pageSize = getPageSize();
    const data = await api(`/services/${encodeURIComponent(name)}?pageSize=${pageSize}`);
    if (version !== _detailVersion) return;
    const inboxes = data.inboxes || [];
    const failures = data.failures || [];
    const blocks = data.blocks || [];
    const counts = data.counts || { inboxes: inboxes.length, failures: failures.length, blocks: blocks.length };
    const st = data.stats;
    const statsLine = st ? `<div class="svc-stats">${t('svc.cumulative', {
          created: `<span class="fw-medium">${st.totalInboxes}</span>`,
          success: `<span class="tone-ok">${st.successCount}</span>`,
          failed: `<span class="tone-bad">${st.failCount}</span>`,
          discarded: `<span class="tone-warn">${st.discardCount ?? 0}</span>`,
          first: `<span class="time">${fmtTime(st.firstUsed, 'date')}</span>`,
        })}</div>` : '';
    area.innerHTML = `
      <div class="panel">
        <div class="panel-header">
          <span class="panel-title">${targetEl(name)} ${t('common.detail')}</span>
          <div class="panel-actions">${iconBtn('x', t('common.close'), on('click', 'closeServiceDetail'), 'blue')}</div>
        </div>
        ${statsLine}
        <div class="panel-body"><h4 id="svc-heading-inboxes" class="fs-md fw-semibold text-2">${t('svc.recent_inboxes', { n: counts.inboxes })}</h4></div>
        <div class="table-wrap"><table><thead><tr><th>${t('common.address')}</th><th>${t('common.provider')}</th><th>${t('common.status')}</th><th>${t('common.created')}</th></tr></thead><tbody id="svc-d-inboxes"></tbody></table></div>
        <div id="svc-d-inboxes-pager"></div>
      </div>
      <div class="panel"><div class="panel-header"><span class="panel-title">${esc(t('dispatch.svc_title'))}</span></div><div id="svc-dispatch"><div class="dispatch-note">${t('common.loading') || 'Loading...'}</div></div></div>
      <div class="panel">
        <div class="panel-header"><span id="svc-heading-failures" class="panel-title tone-bad">${t('svc.failures_title', { n: counts.failures })}</span></div>
        <div class="table-wrap"><table><thead><tr><th>${t('common.provider')}</th><th>${t('common.domain')}</th><th>${t('common.time')}</th></tr></thead><tbody id="svc-d-failures"></tbody></table></div>
        <div id="svc-d-failures-pager"></div>
      </div>
      <div class="panel">
        <div class="panel-header"><span id="svc-heading-blocks" class="panel-title tone-warn">${t('svc.blocks_title', { n: counts.blocks })}</span></div>
        <div class="table-wrap"><table><thead><tr><th>${t('common.domain')}</th><th>${t('common.provider')}</th><th>${t('block.time')}</th><th>${t('block.reason')}</th></tr></thead><tbody id="svc-d-blocks"></tbody></table></div>
        <div id="svc-d-blocks-pager"></div>
      </div>`;
    delete _pageState['svc-d-inboxes']; delete _pageState['svc-d-failures']; delete _pageState['svc-d-blocks'];
    loadServiceDispatch(name);
    const endpoint = (pageKey, page, size) => api(`/services/${encodeURIComponent(name)}?pageSize=${size}&${pageKey}=${page}`);
    const section = (field, key, label, render) => {
      let initial = true;
      const fetchPage = async (page, size) => {
        const reuse = initial && page === 1 && size === pageSize;
        initial = false;
        const result = reuse ? data : await endpoint(key, page, size);
        return { page: result.pages[field], total: result.counts[field], rows: result[field] };
      };
      return paginateRemote(`svc-d-${field}`, fetchPage, (rows, page) => {
        document.getElementById(`svc-heading-${field}`).textContent = t(label, { n: page.total });
        render(rows);
      }, `svc-d-${field}-pager`, () => version === _detailVersion);
    };
    const inboxRender = rows => renderDetailRows('svc-d-inboxes', rows, 'common.no_data', i => `<tr><td class="mono">${esc(i.address)}</td><td class="text-2">${esc(i.provider)}</td><td>${inboxStatusBadge(i.status)}</td><td class="time">${fmtTime(i.created_at, 'date')}</td></tr>`, 4);
    const failureRender = rows => renderDetailRows('svc-d-failures', rows, 'svc.no_failures', f => `<tr><td class="text-2">${esc(f.provider)}</td><td class="mono">${esc(f.domain)}</td><td class="time">${fmtTime(f.reported_at, 'date')}</td></tr>`, 3);
    const blockRender = rows => renderDetailRows('svc-d-blocks', rows, 'block.empty', b => `<tr><td class="mono">${esc(b.domain)}</td><td class="text-2">${esc(b.provider || '-')}</td><td class="time">${fmtTime(b.blocked_at, 'date')}</td><td class="fs-base">${esc(b.reason || '-')}</td></tr>`, 4);
    await Promise.all([
      section('inboxes', 'inboxPage', 'svc.recent_inboxes', inboxRender),
      section('failures', 'failurePage', 'svc.failures_title', failureRender),
      section('blocks', 'blockPage', 'svc.blocks_title', blockRender),
    ]);
  } catch (e) {
    if (version === _detailVersion) { toast(e.message, 'error'); closeServiceDetail(); }
  }
}
export { closeServiceDetail, filterServices, loadServiceDetail, loadServices };
