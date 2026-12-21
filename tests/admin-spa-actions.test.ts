import { readFileSync } from 'fs';
import { resolve } from 'path';
import { runInNewContext } from 'vm';
import { describe, expect, it } from 'vitest';
import { spaFiles } from './helpers/spa-source.js';

// Handlers are delegated (js/core/actions.js): markup names one with data-on-*,
// boot.js registers it. An inline on* attribute cannot reach a module's
// functions, and a name nobody registered makes a control that does nothing.
const read = (path: string) => readFileSync(resolve(process.cwd(), 'src/public', path), 'utf8');
const sources = spaFiles().filter(path => path.endsWith('.html') || path.endsWith('.js'));

function usedNames(): Set<string> {
  const used = new Set<string>();
  for (const path of sources) {
    const text = read(path);
    for (const m of text.matchAll(/data-on-[a-z]+="([\w$]+)"/g)) used.add(m[1]);
    for (const m of text.matchAll(/\bon\(\s*'[a-z]+(?::\w+)?'\s*,\s*'([\w$]+)'/g)) used.add(m[1]);
  }
  return used;
}

function registeredNames(): Set<string> {
  const boot = read('js/boot.js');
  const call = /\nactions\(\{([\s\S]*?)\}\);/.exec(boot);
  expect(call, 'actions({…}) in boot.js').not.toBeNull();
  return new Set(call![1].split(',').map(s => s.trim().split(':')[0].trim()).filter(Boolean));
}

describe('admin SPA actions', () => {
  // The code result distinguishes throttling from upstream failure using the
  // real API client's error status; preserving only a message hides that state.
  it.each([429, 502])('retains HTTP %s for actionable UI retry states', async status => {
    const source = read('js/core/api.js').replace(/^import .*;\r?\n/gm, '').replace(/^export .*;\r?$/gm, '');
    const context = {
      API: '/api', getToken: () => 'admin-secret',
      fetch: async () => ({ status, ok: false, headers: new Headers({ 'Retry-After': '23' }), json: async () => ({ error: 'Mailbox unavailable' }) }),
    };
    const api = runInNewContext(source + '\napi;', context) as (path: string) => Promise<unknown>;
    await expect(api('/inbox/matching/code?selection=matching')).rejects.toMatchObject({ status, message: 'Mailbox unavailable' });
  });

  it.each([
    { delivery: 'worker', canRestoreImap: true, actions: ['restoreImap', 'deleteImapAccount'] },
    { delivery: 'worker', canRestoreImap: false, actions: ['deleteImapAccount'] },
    { delivery: 'imap', canRestoreImap: false, actions: ['importWorkerDomains', 'testImapAccount', 'deleteImapAccount'] },
  ])('uses the shared issuance switch and icon-only domain actions: $actions', async ({ delivery, canRestoreImap, actions }) => {
    const source = ['js/core/util.js', 'js/core/actions.js', 'js/views/imap.js']
      .map(path => read(path).replace(/^(?:import|export) .*;\r?$/gm, '')).join('\n');
    const table = { rows: [{}], innerHTML: '' };
    await runInNewContext(source + '\nloadImapAccounts()', {
      api: async () => ({ inboundConfigured: true, accounts: [{ id: 'one', domain: 'mail.test', status: 'active', delivery, canRestoreImap }] }),
      t: (key: string) => key,
      document: {
        createElement: () => ({ get innerHTML() { return this.textContent; }, textContent: '' }),
        getElementById: (id: string) => id === 'imap-account-list' ? table : { classList: { add() {}, remove() {} } },
      },
    });
    expect(table.innerHTML).toMatch(/class="toggle"[^>]*><input [^>]*checked[^>]*data-on-change="setDomainStatus"/);
    expect(table.innerHTML).toMatch(/class="toggle"[^>]*><input [^>]*data-on-change="toggleSmtpDomain"/);
    const buttons = [...table.innerHTML.matchAll(/<button ([^>]*)>([\s\S]*?)<\/button>/g)];
    expect(buttons.map(b => b[1].match(/data-on-click="(\w+)"/)?.[1])).toEqual(actions);
    for (const [, attrs, body] of buttons) {
      expect(attrs).toMatch(/\bbtn-icon\b.*title="([^"]+)" aria-label="\1"/);
      expect(body).toMatch(/^<svg [^>]+><.+<\/svg>$/);
    }
  });

  it('renders the regular dashboard without requesting privileged activity or service data', async () => {
    const source = read('js/views/dashboard.js').replace(/^(?:import|export) .*;\r?$/gm, '');
    const calls: string[] = [];
    const own = [{ id: 'my-inbox' }];
    let rendered;
    const grid = { classList: { toggle() {} } };
    await runInNewContext(source + '\nloadDashboard()', {
      _isAdmin: false, _pageState: {}, renderLoading() {}, toast() {},
      loadActivity: () => calls.push('/activity'),
      api: async (path: string) => { calls.push(path); return { inboxes: own }; },
      document: { getElementById: (id: string) => id === 'dash-activity-panel' ? {} : null, querySelector: () => grid },
      paginateTable: (_: string, rows: unknown[]) => { rendered = rows; },
    });
    expect(calls).not.toContain('/activity');
    expect(calls).not.toContain('/services');
    expect(rendered).toEqual(own);
  });

  it('exposes the complete parent-domain and subdomain policy in the manual create form', () => {
    const markup = read('index.html');
    expect(markup).toContain('id="i-inbox-domain"');
    expect(markup).toContain('id="i-inbox-subdomain-mode"');
    expect(markup).toContain('id="i-inbox-subdomain-ratio"');
    expect(markup).toContain('id="i-inbox-subdomain-label"');
    expect(markup).toContain('id="i-inbox-subdomain-max-uses"');
    expect(markup).toContain('data-on-change="syncInboxSubdomain"');

    const source = read('js/views/inboxes.js');
    expect(source).toMatch(/body\.subdomainMode\s*=\s*mode/);
    expect(source).toContain('body.subdomainRatio = Number(');
    expect(source).toContain('/ 100');
    expect(source).toMatch(/body\.subdomain\s*=\s*document\.getElementById/);
    expect(source).toMatch(/body\.subdomainReuse\s*=\s*true/);
    expect(source).toMatch(/body\.subdomainMaxUses\s*=\s*Number\(/);
  });

  it('writes no inline event handler attributes', () => {
    const offenders: string[] = [];
    for (const path of sources) {
      const text = read(path);
      for (const m of text.matchAll(/\son[a-z]+=\\?["']/g)) offenders.push(`${path}:${text.slice(0, m.index).split('\n').length}  ${m[0].trim()}`);
    }
    expect(offenders).toEqual([]);
  });

  it('registers every handler the markup names', () => {
    const registered = registeredNames();
    expect([...usedNames()].filter(name => !registered.has(name))).toEqual([]);
  });

  it('registers no handler the markup no longer names', () => {
    const used = usedNames();
    expect([...registeredNames()].filter(name => !used.has(name))).toEqual([]);
  });
});
