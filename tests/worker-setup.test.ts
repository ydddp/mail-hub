import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import { getDb } from '../src/db.js';
import { hashApiKey } from '../src/crypto.js';
import { app, authHeaders, jsonHeaders } from './helpers/http.js';

const path = '/api/imap/worker-setup';
const post = (part: string, body: object, key = 'admin-secret') => app.request(`${path}/${part}`, {
  method: 'POST', headers: jsonHeaders(key), body: JSON.stringify(body),
});
const get = (url = path) => app.request(url, { headers: authHeaders() });
const input = { domain: 'mail.test', url: 'https://hub.test/internal/inbound-mail', token: 'test-token-never-echo' };
const probe = `mh-check-${'a'.repeat(24)}@mail.test`;
const ingest = (key: string) => app.request('/internal/inbound-mail', {
  method: 'POST', headers: { 'X-Mail-Hub-Secret': key, 'X-Inbound-To': probe }, body: 'Subject: delivery\r\n\r\nprivate content',
});
const secret = config.inboundMailSecret;
const admin = config.apiSecret;
const zone = '1'.repeat(32), account = '2'.repeat(32);
const script = `/accounts/${account}/workers/scripts/mail-hub-inbound`;
const routing = `/zones/${zone}/email/routing`;
const catchAll = `${routing}/rules/catch_all`;
function cloud() {
  const state = { exists: false, ready: true, denied: '', mx: false, endpoint: input.url, old: 'previous@test.org', routed: false };
  const writes: string[] = [];
  const calls = vi.fn(async (url: string, init: RequestInit) => {
    const p = url.replace('https://api.cloudflare.com/client/v4', '');
    const ok = (result: unknown) => Response.json({ success: true, result });
    if (init.method !== 'GET') writes.push(p);
    if (state.denied === p) return Response.json({ success: false, errors: [{ message: input.token }] }, { status: 403 });
    if (p === '/zones?name=mail.test') return ok([{ id: zone, name: input.domain, status: 'active', account: { id: account } }]);
    if (p === routing) return ok({ enabled: state.ready, status: state.ready ? 'ready' : 'unconfigured' });
    if (p.startsWith(`/zones/${zone}/dns_records?`)) return ok(state.mx ? [{ type: 'MX', content: 'other.mail.test' }] : []);
    if (p === `${routing}/dns`) { state.ready = true; return ok({ enabled: true, status: 'ready' }); }
    if (p === `/accounts/${account}/workers/scripts`) return ok(state.exists ? [{ id: 'mail-hub-inbound', handlers: ['email'] }] : []);
    if (p === `${script}/settings`) return state.exists ? ok({ bindings: [
      { type: 'plain_text', name: 'MAIL_HUB_INGEST_URL', text: state.endpoint }, { type: 'secret_text', name: 'MAIL_HUB_INGEST_SECRET' },
    ] }) : Response.json({ success: false, errors: [{ code: 10007 }] }, { status: 404 });
    if (p === script && init.method === 'PUT') { state.exists = true; return ok({ id: 'mail-hub-inbound' }); }
    if (p === catchAll) {
      if (init.method === 'PUT') state.routed = true;
      return ok({ enabled: true, matchers: [{ type: 'all' }], actions: [state.routed ? { type: 'worker', value: ['mail-hub-inbound'] } : { type: 'forward', value: [state.old] }] });
    }
    throw new Error('unexpected Cloudflare call');
  });
  vi.stubGlobal('fetch', calls);
  return { state, writes, calls };
}

describe('Worker setup', () => {
  beforeEach(() => { config.inboundMailSecret = ''; });
  afterEach(() => { config.inboundMailSecret = secret; config.apiSecret = admin; vi.unstubAllGlobals(); });

  it('requires an authenticated administrator, even on an otherwise open install', async () => {
    const { calls } = cloud();
    getDb().prepare('INSERT INTO api_keys (key,name) VALUES (?,?)').run(hashApiKey('regular'), 'regular');
    for (const part of ['key','preview','apply','probe']) expect((await post(part, input, 'regular')).status).toBe(403);
    config.apiSecret = '';
    expect((await get()).status).toBe(403);
    expect((await post('key', {})).status).toBe(403);
    expect((await post('preview', input)).status).toBe(403);
    expect(calls).not.toHaveBeenCalled();
  });

  it('shows a new key once, keeps only its digest and probes only the test address', async () => {
    const key = await post('key', {});
    expect(key.status).toBe(200);
    expect(key.headers.get('cache-control')).toContain('no-store');
    const { secret: first } = await key.json();
    expect(first).toHaveLength(43);
    expect((await post('key', {})).status).toBe(409);
    expect(getDb().prepare('SELECT digest FROM worker_ingest_key').get()).toEqual({ digest: hashApiKey(first) });
    expect(await (await get()).json()).toMatchObject({ configured: true, managed: true, script: expect.stringContaining('message.to') });
    for (const endpoint of [path, '/api/admin/settings', '/api/imap/accounts']) expect(await (await get(endpoint)).text()).not.toContain(first);
    expect((await post('probe', { address: 'person@mail.test' })).status).toBe(400);
    expect(await (await post('probe', { address: probe })).json()).toEqual({ received: false });
    expect((await ingest(first)).status).toBe(200);
    expect(await (await post('probe', { address: probe })).json()).toEqual({ received: true });
    const rotated = await (await post('key', { replace: true })).json();
    expect((await ingest(first)).status).toBe(401);
    config.inboundMailSecret = secret;
    expect((await ingest(secret)).status).toBe(200);
    expect((await ingest(rotated.secret)).status).toBe(200);
  });

  it('validates input before using the token and never echoes provider errors', async () => {
    const { calls, state } = cloud();
    for (const patch of [{ url: 'http://hub.test/internal/inbound-mail' }, { url: 'https://localhost/internal/inbound-mail' }, { domain: 'mail.test/../foo' }, { token: '' }]) {
      expect((await post('preview', { ...input, ...patch })).status).toBe(400);
    }
    expect(calls).not.toHaveBeenCalled();
    state.denied = `${script}/settings`;
    const response = await post('preview', input);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: 'workers_access' });
    expect(calls.mock.calls.every(([url, opts]) => !url.includes(input.token) && opts.redirect === 'error')).toBe(true);
  });

  it('plans read-only, rejects changes, deploys with a secret binding then verifies routing without issuing addresses', async () => {
    const { state, writes, calls } = cloud();
    const plan = await (await post('preview', input)).json();
    expect(plan).toMatchObject({ create: true, route: true, enable: false });
    expect(writes).toEqual([]);
    state.old = 'changed@test.org';
    expect((await post('apply', { ...input, confirmation: plan.confirmation })).status).toBe(409);
    expect(writes).toEqual([]);
    state.old = 'previous@test.org';
    const result = await post('apply', { ...input, confirmation: plan.confirmation });
    expect(result.status).toBe(200);
    expect(writes).toEqual([script, catchAll]);
    const form = calls.mock.calls.find(([url]) => url.endsWith(script))![1].body as FormData;
    const meta = JSON.parse(String(form.get('metadata')));
    expect(await (form.get(meta.main_module) as Blob).text()).toContain('message.raw');
    expect(meta.bindings[0].text).toBe(input.url);
    expect(meta.bindings[1].type).toBe('secret_text');
    expect((await ingest(meta.bindings[1].text)).status).toBe(200);
    expect(await result.text()).not.toContain(meta.bindings[1].text);
    expect(await (await get('/api/imap/accounts')).json()).toMatchObject({ accounts: [], inboundConfigured: true });
    expect(await (await post('preview', input)).json()).toMatchObject({ create: false, route: false });
  });

  it('keeps a successful upload on routing failure and safely resumes without redeploying', async () => {
    const { state, writes, calls } = cloud();
    const plan = await (await post('preview', input)).json();
    const respond = calls.getMockImplementation()!;
    calls.mockImplementation(async (url, opts) => {
      if (url.endsWith(catchAll) && opts.method === 'PUT') return Response.json({ success: false, errors: [{ message: input.token }] }, { status: 403 });
      return respond(url, opts);
    });
    const result = await post('apply', { ...input, confirmation: plan.confirmation });
    expect(await result.json()).toEqual({ error: 'route_failed', completed: ['worker'] });
    expect(state.routed).toBe(false);
    calls.mockImplementation(respond);
    const retry = await (await post('preview', input)).json();
    expect(retry).toMatchObject({ create: false, route: true });
    expect((await post('apply', { ...input, confirmation: retry.confirmation })).status).toBe(200);
    expect(writes).toEqual([script, catchAll]);
    expect(JSON.stringify(getDb().prepare('SELECT * FROM activity_log').all())).not.toContain(input.token);
  });

  it('stops if forwarding changes during deployment', async () => {
    const { state, writes, calls } = cloud();
    const plan = await (await post('preview', input)).json();
    const respond = calls.getMockImplementation()!;
    calls.mockImplementation(async (url, opts) => {
      if (url.endsWith(script) && opts.method === 'PUT') state.old = 'another@test.org';
      return respond(url, opts);
    });
    expect(await (await post('apply', { ...input, confirmation: plan.confirmation })).json()).toEqual({ error: 'changed', completed: ['worker'] });
    expect(writes).toEqual([script]);
  });

  it('protects existing MX and unrelated scripts; enables only an empty zone with explicit consent', async () => {
    const { state, writes } = cloud();
    state.exists = true; state.endpoint = 'https://another.test/internal/inbound-mail';
    expect((await post('preview', input)).status).toBe(409);
    state.exists = false; state.ready = false; state.mx = true;
    expect((await post('preview', input)).status).toBe(409);
    state.mx = false;
    const plan = await (await post('preview', input)).json();
    expect(plan.enable).toBe(true);
    expect((await post('apply', { ...input, confirmation: plan.confirmation })).status).toBe(409);
    expect(writes).toEqual([]);
    expect((await post('apply', { ...input, confirmation: plan.confirmation, enableRouting: true })).status).toBe(200);
    expect(writes).toEqual([script, `${routing}/dns`, catchAll]);
  });
});
