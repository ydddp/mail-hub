import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Hono } from 'hono';
import { config } from '../config.js';
import { hashApiKey, randomSecret, secureCompare } from '../crypto.js';
import { getDb, getRow, logActivity } from '../db.js';
import { inboundConfigured, managedKeyDigest } from '../inbound-mail.js';
import type { AdminEnv } from './admin.js';

export const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const worker = 'mail-hub-inbound';
const scriptSource = () => readFileSync(new URL('../../cloudflare/mail-hub-inbound.js', import.meta.url), 'utf8');
const endpoint = '/internal/inbound-mail';
const idPattern = /^[a-f0-9]{32}$/;
let deploying = false;

// Mounted behind /imap/* requireAdmin. An open installation has no authenticated operator.
export const workerSetup = new Hono<AdminEnv>();
workerSetup.use('*', async (c, next) => {
  c.header('Cache-Control', 'no-store');
  if (!config.apiSecret) return c.json({ error: 'admin_required' }, 403);
  await next();
});
workerSetup.get('/', c => c.json({ configured: inboundConfigured(), managed: Boolean(managedKeyDigest()), worker, endpoint, script: scriptSource() }));

function saveKey(secret: string) {
  getDb().prepare(`INSERT INTO worker_ingest_key(id, digest) VALUES (1, ?)
    ON CONFLICT(id) DO UPDATE SET digest = excluded.digest`).run(hashApiKey(secret));
}

workerSetup.post('/key', async c => {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) return c.json({ error: 'invalid' }, 400);
  if (deploying || (managedKeyDigest() && body.replace !== true)) return c.json({ error: 'key_exists' }, 409);
  const secret = randomSecret(32);
  saveKey(secret);
  logActivity('blue', 'Worker intake key generated');
  return c.json({ secret });
});

workerSetup.post('/probe', async c => {
  const address = (await c.req.json().catch(() => null))?.address;
  const match = typeof address === 'string' && /^mh-check-[a-f0-9]{24}@(.+)$/.exec(address);
  if (!match || !DOMAIN.test(match[1])) {
    return c.json({ error: 'invalid' }, 400);
  }
  const found = getRow(getDb(), `SELECT 1 FROM inbound_messages WHERE recipient = ? AND created_at >= datetime('now','-1 hour') LIMIT 1`, address);
  return c.json({ received: Boolean(found) });
});

export class SetupFailure extends Error {}
interface Rule { enabled: boolean; actions: { type: string; value?: string[] }[]; matchers: { type: string }[]; tag?: string }
interface Routing { enabled: boolean; status: string }
interface Binding { type: string; name: string; text?: string }
interface Zone { id: string; name: string; status: string; account: { id: string } }

// No client-supplied request paths, redirects, provider error bodies or persisted API tokens.
export function cloudflare(token: string) {
  return async function request<T>(path: string, failure: string, body?: FormData | object, method?: 'POST' | 'DELETE'): Promise<T> {
    const form = body instanceof FormData;
    try {
      const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
        method: method ?? (!body ? 'GET' : path.endsWith('/dns') ? 'POST' : 'PUT'),
        redirect: 'error', signal: AbortSignal.timeout(12_000),
        headers: { Authorization: `Bearer ${token}`, ...(body && !form ? { 'Content-Type': 'application/json' } : {}) },
        body: form ? body : body ? JSON.stringify(body) : undefined,
      });
      const data = await response.json() as { success: boolean; result: T; errors?: { code: number }[]; result_info?: { total_pages: number } };
      if (path.includes('/dns_records?per_page=') && (data.result_info?.total_pages ?? 1) > 1) throw new SetupFailure('dns_incomplete');
      if (response.status === 404 && path.endsWith('/settings') && data.errors?.[0]?.code === 10007) throw new SetupFailure('missing_script');
      if (response.status === 429) throw new SetupFailure('rate');
      if (!response.ok || !data.success || !data.result) throw new SetupFailure(failure);
      return data.result;
    } catch (e) {
      if (e instanceof SetupFailure) throw e;
      throw new SetupFailure('network');
    }
  };
}

function targetsWorker(rule: Rule) {
  return rule.enabled && rule.matchers?.length === 1 && rule.matchers[0].type === 'all' && rule.actions?.length === 1
    && rule.actions[0].type === 'worker' && rule.actions[0].value?.length === 1 && rule.actions[0].value[0] === worker;
}

async function inspect(cf: ReturnType<typeof cloudflare>, domain: string, url: string) {
  const zones = await cf<Zone[]>(`/zones?name=${domain}`, 'zones_access');
  const zone = zones.find(z => z.name === domain);
  if (!zone || zone.status !== 'active' || !idPattern.test(zone.id) || !idPattern.test(zone.account?.id)) throw new SetupFailure('zone');
  const routing = `/zones/${zone.id}/email/routing`;
  const scripts = `/accounts/${zone.account.id}/workers/scripts`;
  const script = `${scripts}/${worker}`;
  const catchAll = `${routing}/rules/catch_all`;
  const settings = await cf<Routing>(routing, 'routing_access');
  const enable = !settings.enabled && settings.status === 'unconfigured';
  if (enable) {
    const mx = await cf<unknown[]>(`/zones/${zone.id}/dns_records?type=MX&name=${domain}`, 'dns_access');
    if (!Array.isArray(mx) || mx.length) throw new SetupFailure('mx');
  } else if (!settings.enabled || settings.status !== 'ready') throw new SetupFailure('not_ready');
  const rule = await cf<Rule>(catchAll, 'rules_access');
  if (typeof rule.enabled !== 'boolean' || !Array.isArray(rule.actions)) throw new SetupFailure('rules_access');
  let create = false;
  try {
    const { bindings } = await cf<{ bindings: Binding[] }>(`${script}/settings`, 'workers_access');
    if (!bindings?.some(b => b.name === 'MAIL_HUB_INGEST_URL' && b.type === 'plain_text' && b.text === url)
        || !bindings.some(b => b.name === 'MAIL_HUB_INGEST_SECRET' && b.type === 'secret_text') || !inboundConfigured()) {
      throw new SetupFailure('conflict');
    }
  } catch (e) {
    if (!(e instanceof SetupFailure) || e.message !== 'missing_script') throw e;
    // A settings 404 alone is not permission to replace a script.
    const existing = await cf<{ id: string }[]>(scripts, 'workers_access');
    if (!Array.isArray(existing) || existing.some(item => item.id === worker)) throw new SetupFailure('conflict');
    if (managedKeyDigest()) throw new SetupFailure('key_exists');
    create = true;
  }
  const previous = rule.enabled ? rule.actions.map(a => [a.type, ...(a.value ?? [])].join(' → ')).join(', ') : '';
  const snapshot = (r: Rule) => JSON.stringify([r.enabled, r.matchers, r.actions]);
  const confirmation = createHmac('sha256', config.apiSecret).update(JSON.stringify({ domain, url, script, catchAll, create, enable, rule: snapshot(rule) })).digest('hex');
  const verifyUnchanged = async () => {
    if (snapshot(await cf<Rule>(catchAll, 'rules_access')) !== snapshot(rule)) throw new SetupFailure('changed');
  };
  return { routing, script, catchAll, verifyUnchanged, plan: { domain, url, create, enable, route: !targetsWorker(rule), previous, confirmation } };
}

for (const stage of ['preview', 'apply']) {
  workerSetup.post(`/${stage}`, async c => {
    const body = await c.req.json().catch(() => null);
    const { domain, url, token, confirmation, enableRouting } = body ?? {};
    if (typeof domain !== 'string' || !DOMAIN.test(domain) || typeof url !== 'string' || !url.startsWith('https://')
        || !url.endsWith(endpoint) || !DOMAIN.test(url.slice(8, -endpoint.length))
        || typeof token !== 'string' || !/^[a-zA-Z0-9_-]{10,512}$/.test(token)) return c.json({ error: 'invalid' }, 400);
    const apply = stage === 'apply';
    if (deploying) return c.json({ error: 'busy' }, 409);
    if (apply) deploying = true;
    const completed: string[] = [];
    try {
      const cf = cloudflare(token);
      const { routing, script, catchAll, verifyUnchanged, plan } = await inspect(cf, domain, url);
      if (!apply) return c.json(plan);
      if (typeof confirmation !== 'string' || !secureCompare(confirmation, plan.confirmation) || (plan.enable && enableRouting !== true)) {
        throw new SetupFailure('changed');
      }
      if (plan.create) {
        const key = randomSecret(32);
        const form = new FormData();
        form.set('metadata', JSON.stringify({ main_module: 'worker.js', compatibility_date: '2025-01-01', bindings: [
          { name: 'MAIL_HUB_INGEST_URL', type: 'plain_text', text: url },
          { name: 'MAIL_HUB_INGEST_SECRET', type: 'secret_text', text: key },
        ] }));
        form.set('worker.js', new Blob([scriptSource()], { type: 'application/javascript+module' }), 'worker.js');
        await cf(script, 'upload', form);
        saveKey(key);
        completed.push('worker');
      }
      if (plan.enable) {
        await cf(`${routing}/dns`, 'enable_failed', {});
        completed.push('dns');
        const status = await cf<Routing>(routing, 'routing_access');
        if (!status.enabled || status.status !== 'ready') throw new SetupFailure('not_ready');
      }
      if (plan.route) {
        await verifyUnchanged();
        await cf(catchAll, 'route_failed', { enabled: true, matchers: [{ type: 'all' }], actions: [{ type: 'worker', value: [worker] }] });
        completed.push('catch_all');
      }
      if (!targetsWorker(await cf<Rule>(catchAll, 'rules_access'))) throw new SetupFailure('route_failed');
      logActivity('green', `Worker routing confirmed for ${domain}`);
      return c.json({ ok: true });
    } catch (e) {
      const error = e instanceof SetupFailure ? e.message : 'network';
      if (apply) logActivity('rose', `Worker setup ${domain}: ${error} (completed: ${completed.join(', ') || 'none'})`);
      return c.json({ error, completed }, 409);
    } finally { if (apply) deploying = false; }
  });
}
