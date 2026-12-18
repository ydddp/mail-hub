// js/components/pagination.js — local and server-paged tables.
import { NUMBER, on } from '../core/actions.js';
import { t } from '../core/i18n.js';
import { toast } from '../core/util.js';
// ─── Pagination ───
const _pageState = {};
const _pageCache = {};
function getPageSize() {
  const size = Number(localStorage.getItem('mailhub_pagesize'));
  return [10, 20, 50, 100].includes(size) ? size : 20;
}
function setPageSize(n) { localStorage.setItem('mailhub_pagesize', String(n)); }

function paginateTable(key, allRows, renderFn, containerId) {
  const size = getPageSize();
  if (!_pageState[key]) _pageState[key] = { page: 1 };
  const st = _pageState[key];
  const totalPages = Math.max(1, Math.ceil(allRows.length / size));
  if (st.page > totalPages) st.page = totalPages;
  const start = (st.page - 1) * size;
  renderFn(allRows.slice(start, start + size));
  _pageCache[key] = { data: allRows, renderFn, containerId };
  _renderPager(key, containerId, allRows.length);
}

async function paginateRemote(key, fetchPage, renderFn, containerId, isCurrent = () => true, requestedSize) {
  if (!isCurrent()) return;
  const st = _pageState[key] ||= { page: 1 };
  // Keep the displayed offsets until the replacement page actually arrives.
  const size = requestedSize ?? st.size ?? getPageSize();
  const request = st.request = (st.request || 0) + 1;
  const current = () => _pageState[key] === st && st.request === request && isCurrent();
  _pageCache[key] = { remote: true, fetchPage, renderFn, containerId, isCurrent };
  let page = requestedSize ? 1 : st.page;
  try {
    let data = await fetchPage(page, size);
    if (!current()) return;
    const last = Math.max(1, Math.ceil(data.total / size));
    if (page > last) {
      page = last;
      data = await fetchPage(page, size);
      if (!current()) return;
    }
    st.size = size;
    st.page = st.displayed = data.page || page;
    st.total = data.total;
    renderFn(data.inboxes || data.rows || [], data);
    _renderPager(key, containerId, st.total);
  } catch (error) {
    if (!current()) return;
    st.page = st.displayed || 1;
    if (st.total !== undefined) _renderPager(key, containerId, st.total);
    throw error;
  }
}

function _renderPager(key, containerId, total) {
  const el = document.getElementById(containerId);
  if (!el) return;
  const size = _pageState[key]?.size ?? getPageSize();
  const totalPages = Math.max(1, Math.ceil(total / size));
  if (total <= 10) { el.innerHTML = ''; return; }
  const p = _pageState[key]?.page || 1;
  el.innerHTML = `<div class="pager">
    <button ${p<=1?'disabled':''}${on('click', '_goPage', key, 1)}>${t('pager.first')}</button>
    <button ${p<=1?'disabled':''}${on('click', '_goPage', key, p-1)}>${t('pager.prev')}</button>
    <span class="pager-info"><input aria-label="${t('pager.page')}" type="number" min="1" max="${totalPages}" value="${p}"${on('change', '_goPage', key, NUMBER)}${on('keydown:Enter', '_goPage', key, NUMBER)}> / ${totalPages} <span class="pager-total">(${total})</span></span>
    <button ${p>=totalPages?'disabled':''}${on('click', '_goPage', key, p+1)}>${t('pager.next')}</button>
    <button ${p>=totalPages?'disabled':''}${on('click', '_goPage', key, totalPages)}>${t('pager.last')}</button>
    <select aria-label="${t('pager.items')}" class="pager-size"${on('change', '_changePageSize', NUMBER)}>${[10,20,50,100].map(n=>`<option value="${n}"${n===size?' selected':''}>${n}${t('pager.per_page')}</option>`).join('')}</select>
  </div>`;
}

function _goPage(key, page) {
  const c = _pageCache[key];
  if (!c) return;
  page = Number.isSafeInteger(page) ? page : 1;
  if (c.remote) {
    const size = _pageState[key]?.size ?? getPageSize();
    const totalPages = Math.max(1, Math.ceil((_pageState[key]?.total || 0) / size));
    if (!_pageState[key]) _pageState[key] = { page: 1 };
    _pageState[key].page = Math.max(1, Math.min(page, totalPages));
    return paginateRemote(key, c.fetchPage, c.renderFn, c.containerId, c.isCurrent).catch(error => toast(error.message, 'error'));
  }
  const size = getPageSize();
  const totalPages = Math.max(1, Math.ceil(c.data.length / size));
  if (!_pageState[key]) _pageState[key] = { page: 1 };
  _pageState[key].page = Math.max(1, Math.min(page, totalPages));
  paginateTable(key, c.data, c.renderFn, c.containerId);
}

function _changePageSize(n) {
  setPageSize(n);
  return Promise.all(Object.entries(_pageCache).map(([key, c]) => {
    if (!document.getElementById(c.containerId) || (c.remote && !c.isCurrent())) return;
    if (c.remote) return paginateRemote(key, c.fetchPage, c.renderFn, c.containerId, c.isCurrent, n)
      .catch(error => toast(error.message, 'error'));
    _pageState[key] = { page: 1 };
    paginateTable(key, c.data, c.renderFn, c.containerId);
  }));
}
export { _changePageSize, _goPage, _pageState, getPageSize, paginateRemote, paginateTable };
