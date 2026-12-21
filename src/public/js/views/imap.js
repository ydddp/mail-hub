// js/views/imap.js — IMAP accounts view.
import { addActivity } from '../components/activity.js';
import { CHECKED, on } from '../core/actions.js';
import { api } from '../core/api.js';
import { confirmDialog } from '../core/dialog.js';
import { t } from '../core/i18n.js';
import { setCount } from '../core/motion.js';
import { esc, escAttr, fmtTime, iconBtn, renderEmpty, renderLoadError, renderLoading, setTone, toast, toggleSwitch } from '../core/util.js';
import { loadSmtp, smtpWords } from './smtp-setup.js';
let smtpDomains = [];
async function loadImap() {
  try {
    const s = await api('/imap/stats');
    setCount(document.getElementById('imap-total'), s.total ?? null);
    setCount(document.getElementById('imap-active'), s.active ?? null);
    const tag = document.getElementById('imap-status');
    tag.textContent = t('imap.no_active');
    tag.hidden = s.active !== 0;
  } catch (e) { console.error('loadImap', e); }
  await Promise.all([loadImapAccounts(true), smtpWords()]);
}
async function loadImapAccounts(refreshSmtp = false) {
  renderLoading('imap-account-list', 7);
  const submit = document.getElementById('worker-import');
  const origin = document.getElementById('ws-origin');
  if (origin.value === '' && location.protocol === 'https:') origin.value = location.origin;
  submit.disabled = true;
  try {
    const data = await api('/imap/accounts');
    if (refreshSmtp) smtpDomains = await loadSmtp(data.accounts || []);
    document.getElementById('imap-check-all').checked = false;
    submit.disabled = !data.inboundConfigured;
    document.getElementById('ws-existing').hidden = !data.inboundConfigured;
    const status = document.getElementById('worker-config-status');
    status.textContent = data.inboundConfigured ? t('imap.configured') : t('imap.unconfigured');
    setTone(status, data.inboundConfigured ? 'ok' : 'bad');
    if ((data.accounts || []).length === 0) {
      renderEmpty('imap-account-list', 7, t('imap.empty'), t('ws.title'), on('click', 'openConfigTab', 'imap-config', 'setup', 'ws-domain'));
      return;
    }
    const tbody = document.getElementById('imap-account-list');
    tbody.innerHTML = data.accounts.map(a => {
      const worker = a.delivery === 'worker';
      const active = a.status === 'active';
      const domain = a.domain.trim().toLowerCase();
      const smtp = smtpDomains.find(row => row.domain === domain);
      const connection = worker ? t('imap.local') : `${a.host}:${a.port} · ${a.user}${a.tls ? ' · TLS' : ''}`;
      const statusText = worker
        ? (a.last_received_at ? `${t('imap.latest')} ${fmtTime(a.last_received_at, 'date')}` : t('imap.no_mail'))
        : (a.last_checked_at ? `${t('imap.last_checked')} ${fmtTime(a.last_checked_at, 'date')}` : '');
      const modeAction = worker
        ? (a.canRestoreImap ? iconBtn('restore', t('imap.restore'), on('click', 'restoreImap', a.id, a.domain)) : '')
        : iconBtn('cloud', t('imap.switch'), on('click', 'importWorkerDomains', a.domain));
      return `
      <tr>
        <td><input type="checkbox" class="imap-check" value="${escAttr(a.id)}"></td>
        <td>${esc(a.domain)}</td>
        <td>${worker ? 'Cloudflare Worker' : 'IMAP'}</td>
        <td>${toggleSwitch(active, on('change', 'setDomainStatus', a.id, CHECKED), t(active ? 'imap.pause' : 'imap.resume'))}</td>
        <td>${toggleSwitch(smtp?.enabled, on('change', 'toggleSmtpDomain', domain, CHECKED), `${t('smtp.title')} · ${domain}`)}${smtp?.pending ? ` <span class="badge badge-warn">${t('smtp.pending')}</span>` : ''}</td>
        <td>${esc(connection)}${statusText ? `<br><span class="field-hint">${esc(statusText)}</span>` : ''}</td>
        <td>
          ${modeAction}
          ${worker ? '' : iconBtn('test', t('common.test'), on('click', 'testImapAccount', a.id), 'blue')}
          ${iconBtn('trash', t('common.delete'), on('click', 'deleteImapAccount', a.id), 'danger')}
        </td>
      </tr>
    `;
    }).join('');
  } catch (e) { console.error('loadImapAccounts', e); renderLoadError('imap-account-list', 7, e, on('click', 'loadImapAccounts', true)); }
}
async function importWorkerDomains(domain) {
  const input = document.getElementById('worker-domains');
  const domains = domain ? [domain] : input.value.split(/[\s,，]+/).filter(Boolean);
  if (!domains.length) { input.focus(); return; }
  if (!await confirmDialog(t('imap.switch'), t('imap.confirm_worker', { n: domains.length }))) return;
  const active = !domain && document.getElementById('worker-issue').checked;
  try {
    const result = await api('/imap/worker-domains', { method: 'POST', body: JSON.stringify({ domains, active }) });
    const message = t('imap.import_done', result);
    if (domain) toast(message);
    else {
      input.value = '';
      document.getElementById('worker-result').textContent = message;
    }
    addActivity('green', message);
    await loadImap();
  } catch (e) { toast(e.message, 'error'); }
}
async function setDomainStatus(id, active) {
  try {
    const status = active ? 'active' : 'inactive';
    await api(`/imap/accounts/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify({ status }) });
    toast(t(active ? 'op.enabled' : 'op.disabled'));
  } catch (e) { toast(e.message, 'error'); await loadImap(); return; }
  await loadImap();
}
async function restoreImap(id, domain) {
  if (!await confirmDialog(t('imap.restore'), t('imap.confirm_restore', { domain }))) return;
  try {
    await api(`/imap/accounts/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify({ delivery: 'imap' }) });
    toast(t('imap.restored', { domain }));
    await loadImap();
  } catch (e) { toast(e.message, 'error'); }
}
async function addImapAccount() {
  const status = document.getElementById('imap-add-status');
  const body = {
    host: document.getElementById('imap-host').value.trim(),
    port: parseInt(document.getElementById('imap-port').value) || 993,
    user: document.getElementById('imap-user').value.trim(),
    password: document.getElementById('imap-password').value,
    domain: document.getElementById('imap-domain').value.trim(),
    tls: document.getElementById('imap-tls').checked,
  };
  if (!body.host || !body.user || !body.password || !body.domain) {
    status.textContent = t('imap.fill_all_fields'); setTone(status, 'bad'); return;
  }
  status.textContent = t('imap.adding'); setTone(status, 'muted');
  try {
    await api('/imap/accounts', { method: 'POST', body: JSON.stringify(body) });
    status.textContent = t('imap.added'); setTone(status, 'ok');
    document.getElementById('imap-host').value = '';
    document.getElementById('imap-user').value = '';
    document.getElementById('imap-password').value = '';
    document.getElementById('imap-domain').value = '';
    loadImap();
  } catch (e) {
    status.textContent = t('imap.add_failed') + e.message; setTone(status, 'bad');
  }
}
async function testImapAccount(id) {
  try {
    const data = await api('/imap/accounts/' + id + '/test', { method: 'POST' });
    if (data.ok) addActivity('green', t('imap.test_ok') + id.slice(0, 8));
    else addActivity('rose', t('imap.test_fail') + (data.error || ''));
  } catch (e) {
    addActivity('rose', t('imap.test_fail') + e.message);
  }
  loadImapAccounts();
}
async function deleteImapAccount(id) {
  if (!await confirmDialog(t('common.delete'), t('imap.confirm_delete_hint'))) return;
  await api('/imap/accounts/' + id, { method: 'DELETE' });
  loadImap();
}
async function deleteImapSelected() {
  const checked = document.querySelectorAll('.imap-check:checked');
  if (!checked.length) return;
  if (!await confirmDialog(t('imap.batch_delete'), t('imap.confirm_batch_delete', {n: checked.length}))) return;
  for (const cb of checked) {
    await api('/imap/accounts/' + cb.value, { method: 'DELETE' });
  }
  loadImap();
}
function toggleAllImap(checked) {
  document.querySelectorAll('.imap-check').forEach(cb => { cb.checked = checked; });
}
export { importWorkerDomains, restoreImap, setDomainStatus, addImapAccount, deleteImapAccount, deleteImapSelected, loadImap, loadImapAccounts, testImapAccount, toggleAllImap };
