// js/core/api.js — API client and batch-job polling.
import { t } from './i18n.js';
import { API, getToken, toast } from './util.js';
import { _isAdmin, doLogout } from '../shell/session.js';
import { loadOutlookAccounts, loadOutlookStats } from '../views/outlook.js';
import { loadYydsAccounts, loadYydsStats } from '../views/yyds.js';
async function api(path, opts = {}) {
  const token = getToken();
  const headers = { 'Content-Type': 'application/json', ...opts.headers };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch(API + path, { ...opts, headers });
  if (res.status === 401) { doLogout(); throw new Error('Unauthorized'); }
  let data;
  try { data = await res.json(); } catch { throw new Error(`HTTP ${res.status}`); }
  if (!res.ok) {
    const error = new Error(data.error || `HTTP ${res.status}`);
    error.status = res.status;
    if (Array.isArray(data.completed)) error.completed = data.completed;
    throw error;
  }
  return data;
}

// GET /api/inboxes is server-paginated (default pageSize 50, max 100) while the
// tables here paginate client-side over a full array. Without this, the UI
// silently showed only the newest 50 rows and the pager reported 50 as the
// total. Walk the pages using the `total` the endpoint returns.
async function apiAllInboxes(path) {
  // Callers build query strings that can end in '?' or '&'; normalize so the
  // paging params always append cleanly.
  const base = path.replace(/[?&]+$/, '');
  const sep = base.includes('?') ? '&' : '?';
  const PAGE_SIZE = 100;
  const first = await api(`${base}${sep}page=1&pageSize=${PAGE_SIZE}`);
  const rows = first.inboxes || [];
  const total = Number(first.total);
  if (!Number.isFinite(total) || total <= rows.length) return { ...first, inboxes: rows };
  const lastPage = Math.ceil(total / PAGE_SIZE);
  const rest = await Promise.all(
    Array.from({ length: lastPage - 1 }, (_, i) => api(`${base}${sep}page=${i + 2}&pageSize=${PAGE_SIZE}`)),
  );
  for (const page of rest) rows.push(...(page.inboxes || []));
  return { ...first, inboxes: rows };
}

// Short requests track durable batch jobs independently of the current view.
const poolJobs = new Map();
const poolJobPollers = new Map();

function lockPoolActions(pool, busy) {
  document.querySelectorAll(`[data-batch-pool="${pool}"]`).forEach(control => {
    control.dataset.batchBusy = busy ? '1' : '0';
    if (control instanceof HTMLButtonElement) control.disabled = busy || control.hasAttribute('data-loading');
    else control.setAttribute('aria-disabled', String(busy));
  });
}

function renderPoolJob(job, retrying = false) {
  const previous = poolJobs.get(job.pool);
  if (previous && (job.createdAt < previous.createdAt || (job.id === previous.id && job.updatedAt < previous.updatedAt))) return false;
  poolJobs.set(job.pool, job);
  const action = job.kind === 'outlook-renew' ? t('outlook.batch_renew')
    : job.pool === 'outlook' ? t('outlook.batch_check') : t('yyds.batch_check');
  const summary = job.summary;
  const countsKey = job.kind === 'outlook-renew' ? (job.retryOf ? 'batch.renew_retry_counts' : 'batch.renew_counts') : 'batch.counts';
  const skipped = summary.skipped ? t('batch.skipped', summary) + ' / ' : '';
  const counts = skipped + t(countsKey, summary);
  document.getElementById(`${job.pool}-batch-progress`).hidden = false;
  document.getElementById(`${job.pool}-batch-text`).textContent = t('batch.progress', {
    action, state: t(`batch.${job.status}`), done: job.completed, total: job.total,
  }) + ' · ' + counts + (retrying ? ' · ' + t('batch.retrying') : '');
  const bar = document.getElementById(`${job.pool}-batch-bar`);
  bar.max = Math.max(1, job.total);
  bar.value = job.total ? job.completed : job.status === 'completed' ? 1 : 0;
  bar.setAttribute('aria-label', action);
  if (job.pool === 'outlook') {
    document.getElementById('outlook-batch-retry').hidden = !(job.retryableUnknown > 0 && job.status !== 'running');
  }
  lockPoolActions(job.pool, job.status === 'running');
  return true;
}

function watchPoolJob(job) {
  if (!renderPoolJob(job)) return;
  const existing = poolJobPollers.get(job.pool);
  if (existing?.id === job.id) return;
  if (existing) clearTimeout(existing.timer);
  poolJobPollers.delete(job.pool);
  if (job.status !== 'running') return;
  const poller = { id: job.id, timer: null };
  poolJobPollers.set(job.pool, poller);
  const poll = async () => {
    if (poolJobPollers.get(job.pool) !== poller) return;
    let delay = 2000;
    try {
      const data = await api(`/batch-jobs/${encodeURIComponent(job.id)}`, { cache: 'no-store', signal: AbortSignal.timeout(10000) });
      if (poolJobPollers.get(job.pool) !== poller) return;
      renderPoolJob(data.job);
      if (data.job.status !== 'running') {
        poolJobPollers.delete(job.pool);
        toast(t(`batch.${data.job.status}`), data.job.status === 'completed' ? 'success' : 'error');
        if (job.pool === 'outlook') await Promise.all([loadOutlookStats(), loadOutlookAccounts()]);
        else await Promise.all([loadYydsStats(), loadYydsAccounts()]);
        return;
      }
    } catch (e) {
      if (poolJobPollers.get(job.pool) !== poller) return;
      renderPoolJob(poolJobs.get(job.pool), true);
      delay = 4000;
    }
    if (poolJobPollers.get(job.pool) === poller) poller.timer = setTimeout(poll, delay);
  };
  poller.timer = setTimeout(poll, 2000);
}

async function restorePoolJob(pool) {
  if (!_isAdmin) return;
  try {
    const manual = pool === 'outlook' ? '&manual=true' : '';
    const data = await api(`/batch-jobs?pool=${pool}${manual}`, { cache: 'no-store', signal: AbortSignal.timeout(10000) });
    if (!_isAdmin) return;
    if (!data.jobs.length && !poolJobs.has(pool)) {
      document.getElementById(`${pool}-batch-progress`).hidden = true;
      lockPoolActions(pool, false);
    }
    data.jobs.forEach(watchPoolJob);
  } catch (e) {
    if (!_isAdmin || poolJobPollers.has(pool)) return;
    console.warn('Batch progress lookup failed', e);
    const previous = poolJobs.get(pool);
    if (previous) renderPoolJob(previous, true);
    else {
      document.getElementById(`${pool}-batch-progress`).hidden = false;
      document.getElementById(`${pool}-batch-text`).textContent = t('batch.retrying');
    }
    const poller = { id: null, timer: null };
    poolJobPollers.set(pool, poller);
    poller.timer = setTimeout(() => {
      if (poolJobPollers.get(pool) !== poller) return;
      poolJobPollers.delete(pool);
      void restorePoolJob(pool);
    }, 4000);
  }
}

async function submitPoolJob(pool, path, body) {
  if (poolJobs.get(pool)?.status === 'running') return toast(t('batch.busy'), 'error');
  lockPoolActions(pool, true);
  try {
    const data = await api(path, { method: 'POST', body, signal: AbortSignal.timeout(10000) });
    watchPoolJob(data.job);
    toast(t('batch.started'));
  } catch (e) {
    toast(t('batch.start_uncertain') + ': ' + e.message, 'error');
    await restorePoolJob(pool);
  } finally {
    lockPoolActions(pool, poolJobs.get(pool)?.status === 'running');
  }
}

function beginPoolJob(path, body) {
  const pool = path.startsWith('/outlook/') ? 'outlook' : 'yyds';
  return submitPoolJob(pool, path, JSON.stringify({ ...body, background: true }));
}

function retryOutlookUnknown(event) {
  event.preventDefault();
  if (document.getElementById('outlook-batch-retry').dataset.batchBusy === '1') return;
  const job = poolJobs.get('outlook');
  if (job?.retryableUnknown > 0 && job.status !== 'running') {
    return submitPoolJob('outlook', `/batch-jobs/${encodeURIComponent(job.id)}/retry-unknown`);
  }
}

function stopPoolJobPolling() {
  poolJobPollers.forEach(poller => clearTimeout(poller.timer));
  poolJobPollers.clear();
  poolJobs.clear();
  for (const pool of ['outlook', 'yyds']) {
    document.getElementById(`${pool}-batch-progress`).hidden = true;
    lockPoolActions(pool, false);
  }
}
export { api, apiAllInboxes, beginPoolJob, restorePoolJob, retryOutlookUnknown, stopPoolJobPolling };
