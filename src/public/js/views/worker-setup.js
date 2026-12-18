// One domain per walkthrough. Secrets never go into data-args, history or browser storage.
import { on } from '../core/actions.js';
import { api } from '../core/api.js';
import { confirmDialog } from '../core/dialog.js';
import { t } from '../core/i18n.js';
import { esc, escAttr, iconBtn, setTone, toast } from '../core/util.js';
import { loadImap } from './imap.js';

const wsPath = '/imap/worker-setup';
const wsEl = id => document.getElementById('ws-' + id);
const wsPost = (action, body) => api(`${wsPath}/${action}`, { method: 'POST', body: JSON.stringify(body) });
let walkthrough = null;

function resetWorkerSetup() {
  walkthrough = null;
  wsEl('page').replaceChildren();
  wsEl('page').hidden = true;
  wsEl('start').hidden = false;
  wsEl('feedback').textContent = '';
}
function wsNote(text, tone = 'muted') {
  wsEl('feedback').textContent = text;
  setTone(wsEl('feedback'), tone);
}
function wsAction(action, key, primary = false) {
  return `<button class="btn${primary ? ' btn-primary' : ''}"${on('click', 'workerStep', action)}>${t('ws.' + key)}</button>`;
}
function wsCopy(field, label, value, secret = false) {
  return `<div class="form-group"><label for="ws-${field}">${esc(label)}</label><div class="ws-copy">
    <input id="ws-${field}" readonly autocomplete="off" type="${secret ? 'password' : 'text'}" value="${escAttr(value)}"${on('click', 'selectText', { $: 'el' })}>
    ${iconBtn('copy', t('common.copy'), on('click', 'copyWorkerField', field))}</div></div>`;
}
async function copyWorkerField(field) {
  const el = wsEl(field);
  try { await navigator.clipboard.writeText(el.value); toast(t('toast.copied')); }
  catch {
    if (el.type === 'password') el.type = 'text';
    if (field === 'code') el.closest('details').open = true;
    el.select(); wsNote(t('ws.copy_hint'));
  }
}
function wsPage(title, content, actions) {
  const page = wsEl('page');
  wsEl('start').hidden = true;
  page.innerHTML = `<h3 tabindex="-1">${t('ws.' + title)} · ${esc(walkthrough.domain)}</h3>${content}
    <div class="pane-actions">${wsAction('back', 'back')}<span class="form-hint"></span>${actions}</div>`;
  page.hidden = false;
  page.querySelector('h3').focus({ preventScroll: true });
}
function wsManual(s) {
  wsPage('manual_title', `
    <ol><li><a href="https://dash.cloudflare.com/" target="_blank" rel="noopener noreferrer">${t('ws.dashboard')} ↗</a> ${t('ws.create')}${wsCopy('name', t('ws.name'), s.worker)}</li>
    <li>${t('ws.paste')}<details><summary>${t('ws.code')}</summary><textarea id="ws-code" class="textarea" rows="6" readonly>${esc(s.script)}</textarea></details>
      ${wsAction('copy', 'copy_script')}</li>
    <li>${t('ws.bindings')}
      ${wsCopy('url', 'MAIL_HUB_INGEST_URL · Text', s.url)}
      <div id="ws-keybox"><p class="form-hint">${t(s.configured ? 'ws.keep' : 'ws.generate_hint')}</p>${wsAction('key', s.managed ? 'rotate' : 'generate')}</div></li>
    <li>${t('ws.routing')}</li></ol>`, wsAction('verify', 'next', true));
}
function wsAuto(s) {
  wsPage('auto_title', `
    <ol><li><a href="https://dash.cloudflare.com/profile/api-tokens" target="_blank" rel="noopener noreferrer">${t('ws.token_link')} ↗</a> ${t('ws.token_create')}</li>
    <li>${t('ws.permissions')}<ul><li>${t('ws.account_edit')}</li><li>${t('ws.zone_read')}</li><li>${t('ws.settings_read')}</li><li>${t('ws.rules_edit')}</li></ul>
      <p class="form-hint">${t('ws.dns_permission')}</p></li>
    <li>${t('ws.token_scope', { domain: esc(s.domain) })}</li></ol>
    <div class="form-group"><label for="ws-token">Cloudflare API Token</label><input id="ws-token" type="password" autocomplete="new-password" spellcheck="false">
    <span class="field-hint">${t('ws.private')}</span></div>`, wsAction('preview', 'preview', true));
}
function wsVerify(s) {
  s.address = `mh-check-${crypto.randomUUID().replaceAll('-', '').slice(0, 24)}@${s.domain}`;
  wsPage('verify_title', `<p>${t('ws.send')}</p>${wsCopy('address', t('ws.test_address'), s.address)}
    <a href="mailto:${s.address}?subject=Mail%20Hub%20test&amp;body=Delivery%20test">${t('ws.mailto')} ↗</a>
    <p class="form-hint">${t('ws.probe_hint')}</p>`, wsAction('probe', 'check', true));
}

async function wsDeploy(s) {
  const field = wsEl('token');
  if (!field.value.trim()) { field.focus(); wsNote(t('ws.need_token'), 'bad'); return; }
  const input = { domain: s.domain, url: s.url, token: field.value.trim() };
  field.value = '';
  wsNote(t('ws.checking'));
  const plan = await wsPost('preview', input);
  if (s !== walkthrough) return;
  if (plan.create || plan.route || plan.enable) {
    const changes = [s.domain, s.url, t(plan.create ? 'ws.new_script' : 'ws.reuse'),
      plan.enable ? t('ws.enable_dns') : t('ws.keep_dns'),
      plan.route ? t('ws.route_change', { old: plan.previous || t('ws.off') }) : t('ws.route_ok'), t('ws.proceed')];
    if (!await confirmDialog(t('ws.review'), changes.join('\n'))) {
      if (s === walkthrough) wsNote(t('ws.cancelled'));
      return;
    }
    if (s !== walkthrough) return;
    wsNote(t('ws.applying'));
    await wsPost('apply', { ...input, confirmation: plan.confirmation, enableRouting: plan.enable });
    if (s !== walkthrough) return;
    await loadImap();
  }
  if (s === walkthrough) { wsVerify(s); wsNote(t('ws.routed'), 'ok'); }
}

async function workerStep(action) {
  if (action === 'back') { resetWorkerSetup(); return; }
  if (action === 'copy') return copyWorkerField('code');
  wsNote('');
  let s = walkthrough;
  try {
    if (!s) {
      const domain = wsEl('domain').value.trim().toLowerCase();
      const origin = wsEl('origin').value.trim().toLowerCase().replace(/\/$/, '');
      const valid = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
      if (!valid.test(domain)) { wsEl('domain').focus(); wsNote(t('ws.bad_domain'), 'bad'); return; }
      if (!window.isSecureContext || !origin.startsWith('https://') || !valid.test(origin.slice(8))) {
        wsEl('origin').focus(); wsNote(t('ws.bad_origin'), 'bad'); return;
      }
      const settings = await api(wsPath);
      if (walkthrough || !wsEl('start').getClientRects().length) return;
      s = walkthrough = { ...settings, domain, url: origin + settings.endpoint };
    }
    if (action === 'manual') return wsManual(s);
    if (action === 'auto') return wsAuto(s);
    if (action === 'preview') return await wsDeploy(s);
    if (action === 'key') {
      if (s.managed && !await confirmDialog(t('ws.rotate'), t('ws.rotate_warn'))) return;
      if (s !== walkthrough) return;
      const { secret } = await wsPost('key', { replace: s.managed });
      if (s !== walkthrough) return;
      s.configured = true;
      wsEl('keybox').innerHTML = wsCopy('key', 'MAIL_HUB_INGEST_SECRET · Secret', '', true) + `<p class="form-hint">${t('ws.once')}</p>`;
      wsEl('key').value = secret;
      await loadImap();
    } else if (action === 'verify') {
      if (!s.configured) { wsNote(t('ws.generate_hint'), 'bad'); return; }
      wsVerify(s);
    } else if (action === 'probe') {
      const { received } = await wsPost('probe', { address: s.address });
      if (s !== walkthrough) return;
      if (!received) { wsNote(t('ws.pending'), 'warn'); return; }
      s.verified = true;
      wsPage('arrived', `<p>${t('ws.finish_hint')}</p><label class="check-row"><input type="checkbox" id="ws-issue" checked>${t('imap.issue_new')}</label>`, wsAction('finish', 'finish', true));
    } else if (action === 'finish' && s.verified) {
      await api('/imap/worker-domains', { method: 'POST', body: JSON.stringify({ domains: [s.domain], active: wsEl('issue').checked }) });
      if (s !== walkthrough) return;
      resetWorkerSetup(); wsEl('domain').value = '';
      wsNote(t('ws.done', { domain: s.domain }), 'ok');
      await loadImap();
    }
  } catch (e) {
    if (s !== walkthrough) return;
    const key = 'ws.err_' + e.message;
    const hint = t(key);
    const partial = e.completed?.filter(step => ['worker', 'dns', 'catch_all'].includes(step)).map(step => t('ws.did_' + step));
    const reason = hint === key ? t(action === 'finish' ? 'ws.import_error' : 'ws.err_network') : hint;
    wsNote(partial?.length ? `${partial.join(' · ')}. ${reason}` : reason, 'bad');
  }
}

export { workerStep, copyWorkerField, resetWorkerSetup };
