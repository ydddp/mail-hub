// js/views/settings.js — settings view.
import { on } from '../core/actions.js';
import { api } from '../core/api.js';
import { confirmDialog } from '../core/dialog.js';
import { t } from '../core/i18n.js';
import { esc, fmtBytes, fmtTime, iconBtn, renderEmpty, renderLoading, toast } from '../core/util.js';
import { _isAdmin } from '../shell/session.js';
// ─── Settings ───
let _settingsVersion = 0;
let _savedSettings = {};
const settingFields = {
  'set-backup-enabled': 'backup_enabled', 'set-backup-interval': 'backup_interval_hours',
  'set-backup-max': 'backup_max_count', 'set-retention-activity': 'retention_activity_days',
  'set-retention-fail': 'retention_faillog_days', 'set-retention-inbox': 'retention_inbox_days',
  'set-retention-history': 'retention_history_days', 'set-retention-inbound': 'retention_inbound_days',
  'set-proxy-url': 'proxy_url', 'set-batch-concurrency': 'batch_concurrency',
};

function showSetting(field, value) {
  if (field.type === 'checkbox') field.checked = value === '1';
  else field.value = value;
  if (field.id === 'set-proxy-url') updateProxySource();
}

async function loadSettings() {
  if (!_isAdmin) return;
  const version = ++_settingsVersion;
  for (const id of Object.keys(settingFields)) document.getElementById(id).disabled = true;
  loadBackups().catch(e => toast(e.message, 'error'));
  try {
    const [settingsData, infoData] = await Promise.all([
      api('/admin/settings'),
      api('/admin/system-info'),
    ]);
    if (version !== _settingsVersion) return;
    _savedSettings = settingsData.settings;
    for (const [id, key] of Object.entries(settingFields)) {
      const field = document.getElementById(id);
      showSetting(field, _savedSettings[key]);
      field.disabled = false;
    }
    _proxyEnvUrl = settingsData.env?.proxyUrl || '';
    if (_proxyEnvUrl) {
      document.getElementById('set-proxy-url').placeholder = _proxyEnvUrl;
    }
    updateProxySource();
    renderSystemInfo(infoData);
    renderShortcuts();
  } catch (e) {
    toast(e.message, 'error');
  }
}

let _proxyEnvUrl = '';

function updateProxySource() {
  const el = document.getElementById('proxy-source');
  if (!el) return;
  const val = document.getElementById('set-proxy-url').value.trim();
  if (val) {
    el.textContent = t('settings.proxy_src_ui');
  } else if (_proxyEnvUrl) {
    el.textContent = t('settings.proxy_src_env');
  } else {
    el.textContent = '';
  }
}

let _proxySave;
async function resetProxyUrl() {
  // Clicking reset also blurs the input, which can start a PATCH first.
  if (_proxySave) await _proxySave.catch(() => {});
  const field = document.getElementById('set-proxy-url');
  if (field.disabled) return;
  field.value = '';
  updateProxySource();
  return saveSettings.call(field);
}

function renderShortcuts() {
  let list = [...document.querySelectorAll('.nav-icon[data-view]')]
    .filter(el => el.offsetParent !== null)
    .slice(0, 9)
    .map((el, i) => {
      const label = el.closest('.tooltip-wrap')?.querySelector('.tooltip')?.textContent || el.dataset.view;
      return `<div class="shortcut-row"><kbd class="key-cap">Alt+${i + 1}</kbd><span class="text-2">${label}</span></div>`;
    })
    .join('');
  list += `<div class="shortcut-help"><kbd class="key-cap">?</kbd> ${t('settings.shortcut_help')}</div>`;
  document.getElementById('shortcuts-list').innerHTML = list;
}

// Delegated actions bind `this` to the field, even when blur moved focus.
async function saveSettings() {
  const field = this;
  const key = settingFields[field.id];
  if (!key || field.disabled || !_isAdmin) return;
  const value = field.type === 'checkbox' ? String(Number(field.checked)) : field.value.trim();
  const old = _savedSettings[key];
  if (value === old) return;
  if (!field.reportValidity() || (field.type === 'number' && !value)) {
    showSetting(field, old);
    return;
  }
  const version = _settingsVersion;
  const body = { settings: { [key]: value } };
  field.disabled = true;
  try {
    const days = n => n === '-1' ? Infinity : Number(n);
    if (key.startsWith('retention_') && days(value) < days(old)) {
      const msg = key === 'retention_history_days' ? 'settings.retention_confirm' : 'settings.shorten';
      const confirmed = await confirmDialog(t('settings.retention_title'), t(msg));
      if (version !== _settingsVersion) return;
      if (!confirmed) { showSetting(field, old); return; }
      if (key === 'retention_history_days') body.confirmHistoryFrom = old;
    }
    const pending = api('/admin/settings', { method: 'PATCH', body: JSON.stringify(body) });
    if (key === 'proxy_url') _proxySave = pending;
    const result = await pending;
    if (version !== _settingsVersion) return;
    _savedSettings[key] = result.settings[key];
    showSetting(field, _savedSettings[key]);
    toast(t('toast.settings_saved'));
  } catch (e) {
    if (version === _settingsVersion) { toast(e.message, 'error'); await loadSettings(); }
  } finally {
    if (version === _settingsVersion) field.disabled = false;
  }
}

async function triggerBackup() {
  try {
    toast(t('toast.backup_started'));
    await api('/admin/backup', { method: 'POST' });
    toast(t('toast.backup_done'));
    await Promise.all([loadBackups(), api('/admin/system-info').then(renderSystemInfo)]);
  } catch (e) { toast(e.message, 'error'); }
}

async function loadBackups() {
  renderLoading('backup-list', 4);
  const data = await api('/admin/backups');
  const rows = data.backups || [];
  if (rows.length === 0) {
    renderEmpty('backup-list', 4, t('backup.empty') || '暂无备份', null, null);
    return data;
  }
  document.getElementById('backup-list').innerHTML = rows.map(b => `
    <tr>
      <td class="mono">${esc(b.filename)}</td>
      <td>${fmtBytes(b.size)}</td>
      <td class="time">${fmtTime(b.createdAt, 'date')}</td>
      <td>${iconBtn('check', t('settings.verify_backup'), on('click', 'verifyBackup', b.filename), 'blue')}${iconBtn('trash', t('common.delete'), on('click', 'deleteBackup', b.filename), 'danger')}</td>
    </tr>
  `).join('');
  return data;
}

async function verifyBackup(filename) {
  try {
    await api(`/admin/backups/${encodeURIComponent(filename)}/verify`, { method: 'POST' });
    toast(t('toast.backup_verified'));
  } catch (e) { toast(e.status === 422 ? t('toast.backup_invalid') : e.message, 'error'); }
}

async function deleteBackup(filename) {
  if (!await confirmDialog(t('dialog.confirm_delete'), t('dialog.delete_backup', {name: filename}))) return;
  try {
    await api(`/admin/backups/${encodeURIComponent(filename)}`, { method: 'DELETE' });
    toast(t('toast.backup_deleted'));
    await loadBackups();
  } catch (e) { toast(e.message, 'error'); }
}

let _checkingUpdates = false;

async function checkForUpdates() {
  if (_checkingUpdates) return false;
  const button = document.getElementById('check-update-btn');
  _checkingUpdates = true;
  if (button) {
    button.disabled = true;
    button.textContent = t('settings.checking_updates');
  }

  try {
    const result = await api('/admin/update-check');
    if (result.updateAvailable) {
      toast(t('settings.update_available', {
        latest: result.latestVersion,
        current: result.currentVersion,
      }), 'warning');
    } else if (result.source === 'github-feed') {
      toast(t('settings.update_feed_no_update', {
        latest: result.latestVersion,
        current: result.currentVersion,
      }), 'warning');
    } else if (result.currentVersion !== result.latestVersion) {
      toast(t('settings.version_ahead', {
        current: result.currentVersion,
        latest: result.latestVersion,
      }));
    } else {
      toast(t('settings.version_latest', { version: result.latestVersion }));
    }
  } catch (error) {
    toast(t('settings.update_check_failed', { error: error.message }), 'error');
  } finally {
    _checkingUpdates = false;
    if (button) {
      button.disabled = false;
      button.textContent = t('settings.check_updates');
    }
  }
  return false;
}

function renderSystemInfo(info) {
  document.getElementById('system-info').innerHTML = `
    <tr><th>${t('settings.version')}</th><td>
      <div class="version-cell">
        <span>${esc(info.version)}</span>
        <button id="check-update-btn" class="btn btn-sm"${on('click', 'checkForUpdates')}>${t('settings.check_updates')}</button>
      </div>
    </td></tr>
    <tr><th>${t('settings.db_path')}</th><td class="mono">${esc(info.dbPath)}</td></tr>
    <tr><th>${t('settings.db_size')}</th><td>${fmtBytes(info.dbSize)}</td></tr>
    <tr><th>${t('settings.uptime')}</th><td>${Math.floor((info.uptime || 0) / 3600)} ${t('common.hours')} ${Math.floor(((info.uptime || 0) % 3600) / 60)} ${t('common.minutes')}</td></tr>
  `;
}
export { checkForUpdates, deleteBackup, loadSettings, resetProxyUrl, saveSettings, triggerBackup, updateProxySource, verifyBackup };
