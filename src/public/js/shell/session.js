// js/shell/session.js — login, logout, entering the app.
import { api, stopPoolJobPolling } from '../core/api.js';
import { applyLang, t } from '../core/i18n.js';
import { API } from '../core/util.js';
import { clearCodeSession } from '../views/inboxes.js';
import { resetWorkerSetup } from '../views/worker-setup.js';
import { resetSmtp } from '../views/smtp-setup.js';
import { closeMobileMore, refreshMobileMoreChrome, refreshNavLabels } from './navigation.js';
import { loadDashboard } from '../views/dashboard.js';
// ─── Login / Logout ───
// Whether the token is the admin secret; set by enterApp() and logout, read across the app.
let _isAdmin = false;
window.addEventListener('storage', event => {
  if (event.key === 'token' || event.key === null) {
    document.documentElement.classList.remove('authed');
    window.location.reload();
  }
});
async function doLogin(event) {
  if (event?.preventDefault) event.preventDefault();
  const token = document.getElementById('login-token').value.trim();
  const errEl = document.getElementById('login-error');
  const btn = document.getElementById('login-btn');
  if (!token) { errEl.textContent = t('login.enter_key'); return false; }
  btn.disabled = true;
  errEl.textContent = '';
  try {
    const res = await fetch(API + '/providers', {
      headers: { 'Authorization': `Bearer ${token}` },
    });
    if (!res.ok) throw new Error(t('login.invalid_key'));
    const session = await res.json();
    localStorage.setItem('token', token);
    enterApp(session);
  } catch (e) {
    errEl.textContent = e.message || t('login.failed');
  } finally { btn.disabled = false; }
  return false;
}

function doLogout() {
  const hadSession = localStorage.getItem('token') !== null;
  resetWorkerSetup();
  resetSmtp();
  clearCodeSession();
  stopPoolJobPolling();
  localStorage.removeItem('token');
  _isAdmin = false;
  closeMobileMore();
  document.documentElement.classList.remove('authed');
  document.getElementById('login-token').value = '';
  document.getElementById('login-error').textContent = '';
  // Discard the entire old document, including hidden admin panels, cached
  // pages and pending requests, before accepting another identity.
  if (hadSession) window.location.reload();
}

async function enterApp(session) {
  clearCodeSession();
  // Idempotent on reload (the head script already set it); the load-bearing
  // case is a fresh sign-in, where no token existed when the page opened.
  document.documentElement.classList.add('authed');
  try {
    session ??= await api('/providers');
    _isAdmin = session.isAdmin === true;
  } catch { _isAdmin = false; }
  for (const id of ['nav-keys', 'nav-settings', 'nav-services', 'nav-templates']) document.getElementById(id).hidden = !_isAdmin;
  loadDashboard(session);
  applyLang();
  refreshNavLabels();
  refreshMobileMoreChrome();
}
export { _isAdmin, doLogin, doLogout, enterApp };
