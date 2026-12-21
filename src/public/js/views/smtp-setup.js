import { openConfigTab } from '../components/config-card.js';
import { CHECKED, on } from '../core/actions.js';
import { api } from '../core/api.js';
import { confirmDialog } from '../core/dialog.js';
import { t } from '../core/i18n.js';
import { esc, escAttr, iconBtn, setTone, toast, toggleSwitch } from '../core/util.js';
import { loadImapAccounts } from './imap.js';

const el = key => document.getElementById('smtp-' + key);
const path = '/imap/smtp/';
const post = (action, body) => api(path + action, { method: 'POST', body: JSON.stringify(body) });
let domains = [], dictionary = [], gateway, generation = 0;
function message(error) {
  for (const prefix of ['smtp.err_', 'ws.err_']) {
    const key = prefix + error.message;
    if (t(key) !== key) return t(key);
  }
  return t('smtp.error');
}
function feedback(text, tone = 'muted') {
  el('feedback').textContent = text;
  setTone(el('feedback'), tone);
}
function button(action, type = '') {
  return `<button class="btn ${type}"${on('click','smtpStep',action)}>${t('smtp.' + action)}</button>`;
}
function resetSmtp() {
  generation++;
  el('token').value = '';
  el('info').replaceChildren();
  el('actions').replaceChildren();
  feedback('');
}
function smtpSelect() {
  resetSmtp();
  const domain = el('domain').value;
  const row = domains.find(d => d.domain === domain);
  el('auth').hidden = !domain || !!row?.pending || !!row?.enabled;
  if (!domain) { feedback(t('smtp.choose')); return; }
  const target = row?.mx || gateway?.mx;
  const dns = target ? `<p class="mono">*.${esc(domain)}　MX　10　${esc(target)}</p>` : '';
  const hint = row?.enabled ? 'active' : row?.pending ? 'await' : 'intro';
  el('info').innerHTML = `<p>${esc(t('smtp.' + hint, { domain }))}</p>${dns}`;
  const actions = row?.enabled || row?.pending
    ? button('stop','btn-danger') + '<span class="form-hint"></span>' + button('verify','btn-primary')
    : (row ? button('detach','btn-danger') : '') + '<span class="form-hint"></span>' + button('setup','btn-primary');
  el('actions').innerHTML = actions;
}
async function loadSmtp(accounts) {
  const selected = el('domain').value;
  const names = [...new Set(accounts.map(a => a.domain.trim().toLowerCase()))];
  el('domain').innerHTML = names.map(name => `<option value="${escAttr(name)}">${esc(name)}</option>`).join('');
  if (names.includes(selected)) el('domain').value = selected;
  try {
    ({ domains, gateway } = await api(path + 'status'));
    el('health').textContent = gateway?.online ? t('smtp.online', { mx: gateway.mx, count: domains.filter(d => d.enabled).length, n: gateway.today }) : t('smtp.err_offline');
    setTone(el('health'), gateway?.online ? 'ok' : 'warn');
  } catch (e) {
    domains = []; gateway = null; el('health').textContent = message(e); setTone(el('health'), 'bad');
  }
  smtpSelect();
  return domains;
}
async function toggleSmtpDomain(domain, checked) {
  if (!checked) {
    try {
      if (await confirmDialog(t('smtp.stop'), t('smtp.stop_note', { domain }))) {
        await post('disable',{domain,confirm:true}); toast(t('smtp.stopped'));
      }
    } catch (e) { toast(message(e),'error'); return loadImapAccounts(true); }
    return loadImapAccounts(true);
  }
  // Opening the walkthrough is not consent to change DNS or start issuance.
  await loadImapAccounts(true);
  el('domain').value = domain;
  smtpSelect();
  openConfigTab('imap-config','smtp','smtp-domain');
  el('domain').scrollIntoView({block:'center'});
}
async function smtpStep(action) {
  const domain = el('domain').value;
  const row = domains.find(d => d.domain === domain);
  const step = generation;
  if (action === 'diagnose') { await loadImapAccounts(true); return; }
  if (!domain) return;
  const token = el('token').value.trim();
  el('token').value = '';
  if (token && !window.isSecureContext) { feedback(t('smtp.secure'),'bad'); return; }
  feedback(t('ws.checking'));
  try {
    if (action === 'setup') {
      const plan = await post('preview',{ domain,token });
      if (step !== generation) return;
      const note = [t('smtp.'+plan.action), `${plan.name}  MX  10  ${plan.mx}`, t('smtp.intro',{domain})];
      if (plan.excluded.length) note.push(t('smtp.skip',{n:plan.excluded.length}));
      if (!await confirmDialog(t('smtp.review'),note.join('\n'))) { feedback(''); return; }
      if (step !== generation) return;
      await post('apply',{domain,token,confirmation:plan.confirmation});
      if (step !== generation) return;
      await loadImapAccounts(true);
      if (el('domain').value === domain && plan.action !== 'manual') await smtpStep('verify');
      return;
    }
    if (action === 'verify') {
      const result = await post('verify',{domain});
      if (step !== generation) return;
      if (result.enabled) {
        await loadImapAccounts(true); toast(t('smtp.verified',{domain})); return;
      }
      if (!result.address) { feedback(t('smtp.retry')); return; }
      const address = result.address;
      el('info').innerHTML = `<p>${t('smtp.send')}</p><div class="ws-copy"><input readonly id="smtp-address" class="mono" aria-label="${escAttr(t('ws.test_address'))}" value="${escAttr(address)}"${on('click','selectText',{$:'el'})}>${iconBtn('copy',t('common.copy'),on('click','copySmtpAddress'))}</div>
        <a href="mailto:${escAttr(address)}?subject=Mail%20Hub%20test&amp;body=Delivery%20test">${t('ws.mailto')} ↗</a>`;
      feedback(t('smtp.retry')); return;
    }
    if (action !== 'stop' && action !== 'detach') return;
    if (action === 'detach' && row?.managed && !token) { el('token').focus(); feedback(t('smtp.err_token'),'bad'); return; }
    const note = action === 'stop' ? 'stop_note' : row?.managed ? 'detach_managed' : 'detach_manual';
    if (!await confirmDialog(t('smtp.'+action),t('smtp.'+note,{domain}))) { feedback(''); return; }
    if (step !== generation) return;
    await post(action === 'stop' ? 'disable' : 'detach',{domain, token, confirm:true});
    await loadImapAccounts(true); toast(t(action === 'stop' ? 'smtp.stopped' : 'smtp.detached'));
  } catch (e) { if (step === generation) feedback(message(e),'bad'); }
}
async function copySmtpAddress() {
  const input = el('address');
  try { await navigator.clipboard.writeText(input.value); toast(t('toast.copied')); }
  catch { input.select(); feedback(t('ws.copy_hint')); }
}

function filterSmtpWords() {
  const q = el('filter').value.toLowerCase().trim();
  const list = dictionary.filter(w => w.word.includes(q));
  el('words').innerHTML = list.map(({word,group,enabled}) => `<div>
    ${toggleSwitch(enabled,on('change','smtpWords','toggle',word,CHECKED),`${t(enabled ? 'common.disable' : 'common.enable')} ${word}`)}
    <span class="mono">${esc(word)}</span><span class="field-hint">${t('smtp.'+group)}</span>
    ${group === 'custom' ? iconBtn('trash',t('common.delete'),on('click','smtpWords','remove',word),'danger') : ''}</div>`).join('') || esc(t('common.no_data'));
}
function renderWords(result) {
  dictionary = result.words;
  el('preview').textContent = result.preview.join(' · ') || t('common.no_data');
  filterSmtpWords();
}
async function loadSmtpWords() {
  try { renderWords(await api(path+'words')); }
  catch (e) { el('preview').textContent = message(e); dictionary = []; filterSmtpWords(); }
}
async function smtpWords(action,word,enabled) {
  let change;
  if (action === 'add') {
    const add = el('import').value.split(/\r?\n/).map(w=>w.trim()).filter(Boolean);
    if (!add.length) { el('import').focus(); return; }
    change = {add};
  } else if (action === 'toggle') change = {word,enabled};
  else if (action === 'remove') {
    if (!await confirmDialog(t('common.delete'), t('smtp.remove',{word}))) return;
    change = {remove:word};
  }
  if (!change) return loadSmtpWords();
  try {
    renderWords(await post('words',change));
    if (action === 'add') { el('import').value = ''; toast(t('smtp.imported')); }
  } catch (e) { toast(message(e),'error'); return loadSmtpWords(); }
}
export { loadSmtp, smtpSelect, toggleSmtpDomain, smtpStep, smtpWords, filterSmtpWords, copySmtpAddress, resetSmtp };
