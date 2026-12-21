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
it.each([{ subdomain: 'a.b' }, { subdomain: '-x' }, { subdomain: 'a@b' }, { subdomain: 'a'.repeat(64) },
  { subdomainMode: 'bogus' }, { subdomainMode: 'random', subdomainRatio: 1 }, { subdomainMode: 'mixed', subdomainRatio: -1 },
  { subdomainMode: 'mixed', subdomainRatio: '0.1' }, { subdomainMode: 'none', ...label }, { subdomainReuse: true },
  { ...label, subdomainMaxUses: 1.2, subdomainReuse: true }, { ...label, subdomainReuse: 'false' },
  { ...label, subdomainMaxUses: 5 }, { provider: 'mailtm', subdomainMode: 'dictionary' },
])('rejects invalid options %j', async body => { expect((await create(body)).status).toBe(400); });
it('advertises the Domain Mail request contract to the browser assistant', async () => {
  const res = await app.request('/api/providers', { headers: authHeaders() });
  const { providers } = await res.json();
  expect(providers.filter((p: any) => p.features.subdomains).map((p: any) => p.name)).toEqual(['imap']);
});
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
it('selects only capable parents and draws mixed exactly once', async () => {
  enable();
  for (const [options, match] of [
    [{ subdomainMode: 'mixed', subdomainRatio: 0 }, /@(?:example\.com|other\.example)$/],
    [{ subdomainMode: 'mixed', subdomainRatio: 1 }, /@[a-z]+(?:-[a-z]+)?\.example\.com$/],
    [{ subdomainMode: 'dictionary' }, /@[a-z]+(?:-[a-z]+)?\.example\.com$/],
    [{ subdomainMode: 'random' }, /@[a-z0-9]{8}\.example\.com$/],
    [{ subdomain: 'test-city', username: 'Anna' }, /^anna@test-city\.example\.com$/],
  ] as const) {
    const res = await create(options); expect(res.status).toBe(201); expect((await res.json()).address).toMatch(match);
  }
  expect((await create({ ...label, domain: 'other.example' })).status).toBe(409);
});
it('keeps the mixed root branch on the requested parent even under automatic dispatch', async () => {
  const body = { for: 'client.test', subdomainMode: 'mixed', subdomainRatio: 0 };
  const root = await request('inbox', { ...body, domain: 'other.example' });
  expect((await root.json()).address).toMatch(/@other\.example$/);
  expect((await request('inbox', { ...body, domain: 'missing.example' })).status).toBe(409);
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
it('global dictionary import is atomic, previews are non-consuming and custom words removable', async () => {
  const path = 'imap/smtp/words';
  expect((await request(path, { add: ['northwind', 'bad.name'] })).status).toBe(400);
  const result = await request(path, { add: ['Northwind','northwind'] });
  expect(result.status).toBe(200);
  const { words, preview } = await result.json();
  expect(words.filter((w: any) => w.word === 'northwind')).toEqual([{ word: 'northwind', group: 'custom', enabled: true }]);
  expect(preview).toHaveLength(8);
  expect((await request(path, { remove: 'london' })).status).toBe(400);
  expect((await request(path, { remove: 'northwind' })).status).toBe(200);
  expect(getDb().prepare('SELECT COUNT(*) AS n FROM smtp_labels').get()).toEqual({ n: 0 });
});
