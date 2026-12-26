import { afterEach, describe, expect, it, vi } from 'vitest';
import { hashApiKey } from '../src/crypto.js';
import { getDb, getRow, initDb } from '../src/db.js';
import { BUILTIN_TEMPLATES } from '../src/providers/builtin-templates.js';
import { registry } from '../src/providers/registry.js';
import { TemplateProvider, type TemplateProviderConfig } from '../src/providers/template-provider.js';
import { app, jsonHeaders } from './helpers/http.js';

// New persistent admin contract: only authentication may be retried, stale
// responses cannot replace newer credentials, and a paid asset is claimed once.
type Row = {
  id: string; phase: string; address: string; auth_data: string; variables_json: string;
  operation_id: string | null; operation_lease_until: string | null;
  response_history_json: string; credential_checkpoint_json: string;
  last_status: number | null; updated_at: string; expires_at: string; claimed_inbox_id: string | null;
};
const name = 'recovery-admin';
const prefix = `/api/template-providers/${name}/recoveries`;
const read = () => getRow<Row>(getDb(), 'SELECT * FROM creation_recoveries WHERE provider = ? ORDER BY rowid DESC LIMIT 1', name)!;
const count = () => getRow<{ count: number }>(getDb(), 'SELECT COUNT(*) AS count FROM inboxes')!.count;
const post = (id: string, action: string, token?: string) => app.request(`${prefix}/${id}/${action}`, { method: 'POST', headers: jsonHeaders(token) });
const json = async (response: Response) => await response.json() as any;

function config(builtin = 'mailtm'): TemplateProviderConfig {
  const cfg = structuredClone(BUILTIN_TEMPLATES.find(entry => entry.config.name === builtin)!.config);
  cfg.name = name;
  cfg.domains = { mode: 'static', list: ['recovery.test'] };
  cfg.rateLimit.createPerMinute = 10;
  return cfg;
}

function save(cfg: TemplateProviderConfig) {
  getDb().prepare('INSERT INTO template_providers (name, config_json) VALUES (?, ?)').run(name, JSON.stringify(cfg));
  const provider = new TemplateProvider(cfg);
  registry.register(provider);
  return provider;
}

async function pending() {
  const cfg = config();
  const provider = save(cfg);
  vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(String(url).endsWith('/accounts')
    ? '{"address":"owned@recovery.test","id":"private-account"}' : '{"message":"first auth failed"}',
  { status: String(url).endsWith('/accounts') ? 201 : 401 })));
  await expect(provider.createInbox({ domain: 'recovery.test' })).rejects.toMatchObject({ name: 'TemplateCreationRecoveryError' });
  return { cfg, provider, row: read() };
}

async function ready() {
  const cfg = config('maildrop');
  const provider = save(cfg);
  await provider.createInbox({ username: 'owned', domain: 'recovery.test' });
  return { cfg, provider, row: read() };
}

afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); registry.unregister(name);
});

describe('admin recovery authentication and ownership', () => {

  it('keeps list output controlled and denies all three recovery operations to ordinary keys', async () => {
    const { row } = await pending();
    const response = await app.request(prefix, { headers: jsonHeaders() });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(JSON.parse(text).recoveries).toEqual([expect.objectContaining({ id: row.id, phase: 'auth_pending' })]);
    expect(text).not.toMatch(/password|private-account|config_snapshot|variables_json|auth_data|response_history|credential_checkpoint|api\.mail/);
    getDb().prepare('INSERT INTO api_keys (key, name) VALUES (?, ?)').run(hashApiKey('mk_user'), 'user');
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    expect((await app.request(prefix, { headers: jsonHeaders('mk_user') })).status).toBe(403);
    for (const action of ['retry', 'claim']) expect((await post(row.id, action, 'mk_user')).status).toBe(403);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('does not replay an unknown create or let another provider use the recovery ID', async () => {
    const provider = save(config());
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('create response lost'); }));
    await provider.createInbox({ domain: 'recovery.test' }).catch(() => {});
    const row = read();
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    expect((await post(row.id, 'retry')).status).toBe(409);
    expect((await post(row.id, 'claim')).status).toBe(409);
    expect((await app.request(`/api/template-providers/other/recoveries/${row.id}/retry`, { method: 'POST', headers: jsonHeaders() })).status).toBe(404);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('claims a ready local asset once for admin, including after its inbox is purged', async () => {
    const { row } = await ready();
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    expect((await post(row.id, 'retry')).status).toBe(200);
    const first = await json(await post(row.id, 'claim'));
    expect(first).toMatchObject({ id: expect.any(String), address: row.address, expiresAt: row.expires_at, recovery: { phase: 'claimed' } });
    expect(count()).toBe(1);
    expect(getDb().prepare('SELECT owner_key FROM inboxes WHERE id = ?').get(first.id)).toEqual({ owner_key: null });
    getDb().prepare('INSERT INTO api_keys (key, name) VALUES (?, ?)').run(hashApiKey('mk_user'), 'user');
    expect((await app.request(`/api/inbox/${first.id}/messages`, { headers: jsonHeaders('mk_user') })).status).toBe(404);
    expect((await json(await post(row.id, 'claim'))).id).toBe(first.id);
    expect(count()).toBe(1);
    getDb().prepare('DELETE FROM inboxes WHERE id = ?').run(first.id);
    expect((await json(await post(row.id, 'claim'))).id).toBe(first.id);
    expect((await post(row.id, 'retry')).status).toBe(200);
    expect(read().claimed_inbox_id).toBe(first.id);
    expect(count()).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('authentication operation fencing', () => {

  it.each(['normal', 'retry'].flatMap(origin => ['fetch', 'body'].map(stage => ({ origin, stage }))))('preserves late $origin $stage credentials without overwriting a newer retry operation', async ({ origin, stage }) => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-07T00:00:00Z'));
    const provider = origin === 'normal' ? save(config()) : (await pending()).provider;
    let started!: () => void; const inFlight = new Promise<void>(resolve => { started = resolve; });
    let resolveLate!: (value: any) => void;
    let authCalls = 0;
    const fetch = vi.fn(async (url: string) => {
      if (String(url).endsWith('/accounts')) return new Response('{"address":"owned@recovery.test","id":42}', { status: 201 });
      if (++authCalls > 1) return new Response('{"token":"newest-token"}');
      if (stage === 'fetch') { started(); return new Promise<Response>(resolve => { resolveLate = resolve; }); }
      return { ok: true, status: 200, headers: new Headers(), text: async () => { started(); return new Promise<string>(resolve => { resolveLate = resolve; }); } } as Response;
    });
    vi.stubGlobal('fetch', fetch);
    const old = origin === 'normal' ? provider.createInbox({ domain: 'recovery.test' }).catch(error => error) : post(read().id, 'retry');
    await inFlight;
    const row = read();
    const oldOperation = read().operation_id;
    vi.setSystemTime(Date.parse(read().operation_lease_until!) + 1);
    const newer = await post(row.id, 'retry');
    expect(newer.status).toBe(200);
    const current = read();
    expect(JSON.parse(current.auth_data).token).toBe('newest-token');
    resolveLate(stage === 'fetch' ? new Response('{"token":"late-issued-token"}', { status: 429 }) : '{"token":"late-issued-token"}');
    const lateResult = await old;
    expect(lateResult.status).toBe(409);
    if (origin === 'normal') expect(lateResult.name).toBe('TemplateCreationRecoveryError');
    const final = read();
    expect(final).toMatchObject({ phase: 'ready', auth_data: current.auth_data, last_status: current.last_status, updated_at: current.updated_at, operation_id: current.operation_id });
    expect(JSON.parse(final.credential_checkpoint_json)).toEqual(expect.arrayContaining([expect.objectContaining({ operationId: oldOperation, authData: expect.objectContaining({ token: 'late-issued-token' }) })]));
    expect(final.response_history_json).toContain('late-issued-token');
    expect(fetch).toHaveBeenCalledTimes(origin === 'normal' ? 3 : 2);
  });
});
