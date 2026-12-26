import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import dns from 'node:dns/promises';
import { app, jsonHeaders, authHeaders } from './helpers/http.js';
import { getDb } from '../src/db.js';

const request = (path: string, body: object) => app.request('/api/' + path, {
  method: 'POST', headers: jsonHeaders(), body: JSON.stringify(body),
});
const create = (params: object) => request('inbox', { for: 'client.test', provider: 'imap', ...params });
const label = { subdomain: 'London' };
const mx = 'mx.example.net';
beforeEach(async () => {
  await request('imap/worker-domains', { domains: ['example.com', 'other.example'] });
  vi.spyOn(dns, 'resolveMx').mockResolvedValue([{ exchange: mx, priority: 10 }]);
});
afterEach(() => { vi.restoreAllMocks(); });
function enable() {
  getDb().prepare('INSERT INTO smtp_domains(domain,mx,enabled) VALUES (?,?,1)').run('example.com', mx);
  getDb().prepare(`INSERT INTO smtp_gateway(id,mx,seen_at) VALUES (1,?,datetime('now'))`).run(mx);
}
it('keeps root behavior and never falls back on an explicit child request', async () => {
  const root = await create({ domain: 'example.com' });
  expect((await root.json()).address).toMatch(/@example\.com$/);
  expect((await create(label)).status).toBe(409);
  expect((await request('inbox', { for: 'client.test', subdomainMode: 'random' })).status).toBe(409);
});
it('fails closed on a stale or mismatched gateway and rechecks after DNS', async () => {
  enable();
  getDb().exec(`UPDATE smtp_gateway SET seen_at=datetime('now','-2 minutes')`);
  expect((await create(label)).status).toBe(409);
  getDb().exec(`UPDATE smtp_gateway SET seen_at=datetime('now'), mx='other.example'`);
  expect((await create(label)).status).toBe(409);
  getDb().prepare('UPDATE smtp_gateway SET mx=?').run(mx);
  vi.mocked(dns.resolveMx).mockImplementationOnce(async () => {
    getDb().exec('UPDATE smtp_domains SET enabled=0');
    return [{ exchange: mx, priority: 10 }];
  });
  expect((await create(label)).status).toBe(409);
  expect(getDb().prepare('SELECT * FROM smtp_labels').all()).toEqual([]);
});
it('persists counts across cleanup and bounds concurrent reuse atomically', async () => {
  enable();
  expect((await create(label)).status).toBe(201);
  getDb().exec('DELETE FROM inboxes');
  expect((await create(label)).status).toBe(409);
  const next = () => create({ ...label, subdomainReuse: true, subdomainMaxUses: 2 });
  expect((await Promise.all([next(), next()])).map(r => r.status).sort()).toEqual([201, 409]);
  expect(getDb().prepare('SELECT uses FROM smtp_labels').get()).toEqual({ uses: 2 });
});
it('does not consume allocation on address conflict; close stops new issues but not reads', async () => {
  enable();
  const body = { ...label, subdomainReuse: true, username: 'alex' };
  const { id } = await (await create(body)).json();
  expect((await create(body)).status).toBe(409);
  expect(getDb().prepare('SELECT uses FROM smtp_labels').get()).toEqual({ uses: 1 });
  getDb().exec('UPDATE smtp_domains SET enabled=0');
  expect((await create({ ...label, subdomainReuse: true })).status).toBe(409);
  expect((await app.request(`/api/inbox/${id}/messages`, { headers: authHeaders() })).status).toBe(200);
});
it('checks exact DNS, registered domains and service blocks before issuing', async () => {
  enable();
  vi.mocked(dns.resolveMx).mockResolvedValueOnce([{ exchange: 'elsewhere.example', priority: 10 }]);
  expect((await create(label)).status).toBe(409);
  await request('imap/worker-domains', { domains: ['london.example.com'] });
  expect((await create(label)).status).toBe(409);
  getDb().prepare('INSERT INTO blocks (service,domain) VALUES (?,?)').run('client.test','west.example.com');
  expect((await create({ subdomain: 'west' })).status).toBe(409);
});
