import { Hono } from 'hono';
import { config } from '../config.js';
import { dictionaryLabels, updateWords, words } from '../subdomain-words.js';
import type { AdminEnv } from './admin.js';
import { createHmac, randomBytes } from 'node:crypto';
import { allRows, BLOCK_DOMAIN_SQL, getDb, getRow, logActivity } from '../db.js';
import { secureCompare } from '../crypto.js';
import { mxMatches, SMTP_BASE } from '../subdomains.js';
import { cloudflare, DOMAIN, SetupFailure } from './worker-setup.js';

export const smtpSetup = new Hono<AdminEnv>();
smtpSetup.use('*', async (c, next) => {
  c.header('Cache-Control', 'no-store');
  if (!config.apiSecret) return c.json({ error: 'admin_required' }, 403);
  await next();
});

function dictionary() {
  const list = words();
  return { words: list, preview: dictionaryLabels(list).slice(0, 8) };
}
smtpSetup.get('/words', c => c.json(dictionary()));
smtpSetup.post('/words', async c => {
  if (!updateWords(await c.req.json().catch(() => null))) return c.json({ error: 'invalid_words' }, 400);
  return c.json(dictionary());
});

interface DomainRow {
  domain: string; mx: string; pending: number; enabled: number; managed_record: string | null;
  verified_at: string | null; probe: string | null; excluded: string;
}
interface RecordInfo { name: string; type: string; content: string; id: string; modified_on: string; priority: number }
const idPattern = /^[a-f0-9]{32}$/;
const busy = new Set<string>();
export function smtpBusy(domain: string) { return busy.has(domain.trim().toLowerCase()); }
function gateway() {
  return getRow<{ mx: string; seen_at: string; online: number; today: number }>(getDb(), `SELECT mx, seen_at,
    seen_at > datetime('now','-90 seconds') AS online, CASE WHEN received_day=date('now') THEN received ELSE 0 END AS today FROM smtp_gateway WHERE id=1`);
}
smtpSetup.get('/status', c => c.json({ gateway: gateway() ?? null, domains: allRows(getDb(), `SELECT domain, mx, enabled, pending,
  verified_at, managed_record IS NOT NULL AS managed FROM smtp_domains`) }));

async function inspect(domain: string, mx: string, token: string) {
  const cf = cloudflare(token);
  const zones = await cf<{ id: string; name: string; status: string }[]>(`/zones?name=${domain}`, 'zones_access');
  const zone = zones.find(z => z.name === domain && z.status === 'active');
  if (!zone || !idPattern.test(zone.id)) throw new SetupFailure('zone');
  const path = `/zones/${zone.id}/dns_records`;
  const records = await cf<RecordInfo[]>(`${path}?per_page=5000`, 'dns_access');
  if (!Array.isArray(records) || records.length >= 5000) throw new SetupFailure('dns_incomplete');
  const wildcard = records.filter(r => r.name === `*.${domain}`);
  if (wildcard.length > 1 || wildcard.some(r => r.type !== 'MX' || r.content !== mx)) throw new SetupFailure('conflict');
  const excluded = [...new Set(records.filter(r => r.name.endsWith(`.${domain}`) && r.name !== `*.${domain}`)
    .map(r => r.name.slice(0, -domain.length - 1).split('.').at(-1)!))].sort();
  return { cf, path, record: wildcard[0] as RecordInfo | undefined, excluded };
}

function fingerprint(path: string, record: RecordInfo) {
  if (!idPattern.test(record.id) || !record.modified_on) throw new SetupFailure('dns_access');
  return JSON.stringify([path, record.id, record.modified_on, record.name, record.type, record.content, record.priority]);
}

async function configure(domain: string, token: string, row: DomainRow | undefined, apply: boolean, confirmation: unknown) {
  const host = gateway();
  if (!host?.online) throw new SetupFailure('offline');
  const { mx } = host;
  if (row?.enabled || (row && row.mx !== mx)) throw new SetupFailure('changed');
  const dns = token ? await inspect(domain, mx, token) : null;
  if (!dns && !await mxMatches(`*.${domain}`, mx, true)) throw new SetupFailure('conflict');
  const previous = dns?.record ? fingerprint(dns.path, dns.record) : null;
  if (row?.managed_record && dns && row.managed_record !== previous) throw new SetupFailure('changed');
  const plan = { domain, mx, name: `*.${domain}`, action: !dns ? 'manual' : previous ? 'keep' : 'create', excluded: dns?.excluded ?? [] };
  const signed = createHmac('sha256', config.apiSecret).update(JSON.stringify([plan, dns?.path, previous, row?.managed_record, row?.pending])).digest('hex');
  if (!apply) return { ...plan, confirmation: signed };
  if (typeof confirmation !== 'string' || !secureCompare(confirmation, signed)) throw new SetupFailure('changed');
  let managed = row?.managed_record ?? null;
  if (dns && !previous) {
    const created = await dns.cf<RecordInfo>(dns.path, 'dns_write', { type: 'MX', name: plan.name, content: mx, priority: 10, ttl: 60 }, 'POST');
    if (created.name !== plan.name || created.type !== 'MX' || created.content !== mx) throw new SetupFailure('changed');
    managed = fingerprint(dns.path, created);
  }
  getDb().prepare(`INSERT INTO smtp_domains(domain,mx,managed_record,excluded,pending) VALUES (?,?,?,?,1)
    ON CONFLICT(domain) DO UPDATE SET pending=1, managed_record=excluded.managed_record, excluded=excluded.excluded,
    verified_at=NULL, probe=NULL, probe_until=NULL`).run(domain, mx, managed, dns ? JSON.stringify(dns.excluded) : row?.excluded ?? '[]');
  logActivity('blue', `SMTP ${domain}: pending verification (${plan.action})`);
  return { ...plan, pending: true };
}

async function verify(row: DomainRow) {
  if (!row.pending && !row.enabled) throw new SetupFailure('disabled');
  const host = gateway();
  if (!host?.online || host.mx !== row.mx) throw new SetupFailure('offline');
  const domain = row.domain;
  const name = `check-${randomBytes(6).toString('hex')}.${domain}`;
  if (!await mxMatches(name, row.mx).catch(() => false)) throw new SetupFailure('dns_pending');
  const db = getDb();
  if (row.enabled) return { enabled: true, verifiedAt: row.verified_at };
  if (row.verified_at) {
    db.prepare('UPDATE smtp_domains SET enabled=1, pending=0 WHERE domain=? AND pending=1').run(domain);
    logActivity('green', `SMTP subdomains enabled for ${domain}`);
    return { enabled: true, verifiedAt: row.verified_at };
  }
  const address = `mh-check-${randomBytes(12).toString('hex')}@${name}`;
  db.prepare(`UPDATE smtp_domains SET probe=?,probe_until=datetime('now','+15 minutes') WHERE domain=? AND verified_at IS NULL
    AND (probe IS NULL OR probe_until<=datetime('now'))`).run(address, domain);
  return { enabled: false, address: getRow<{probe:string}>(db, 'SELECT probe FROM smtp_domains WHERE domain=?',domain)?.probe };
}

async function detach(row: DomainRow, token: string) {
  const { domain } = row;
  const db = getDb();
  if (row.enabled || row.pending) throw new SetupFailure('disable_first');
  if (db.prepare(`SELECT 1 FROM inboxes WHERE provider='imap' AND api_base=? AND address LIKE ? AND status='active'
    AND (expires_at IS NULL OR datetime(expires_at)>datetime('now')) LIMIT 1`).get(SMTP_BASE, `%@%.${domain}`)) throw new SetupFailure('leases');
  if (row.managed_record) {
    if (!token) throw new SetupFailure('token');
    const { record, path, cf } = await inspect(domain, row.mx, token);
    if (!record || fingerprint(path, record) !== row.managed_record) throw new SetupFailure('changed');
    const result = await cf<{ id: string }>(`${path}/${record.id}`, 'dns_write', undefined, 'DELETE');
    if (result.id !== record.id) throw new SetupFailure('dns_write');
  }
  db.prepare('DELETE FROM smtp_domains WHERE domain=?').run(domain);
  logActivity('blue', `SMTP detached for ${domain}`);
  return { ok: true };
}

smtpSetup.post('/:action', async c => {
  const action = c.req.param('action');
  const { domain, token = '', confirmation, confirm } = await c.req.json().catch(() => null) ?? {};
  if (typeof domain !== 'string' || !DOMAIN.test(domain) || domain.length > 201 || typeof token !== 'string'
      || (token && !/^[a-zA-Z0-9_-]{10,512}$/.test(token))) return c.json({ error: 'invalid' }, 400);
  if (busy.has(domain)) return c.json({ error: 'busy' }, 409);
  busy.add(domain);
  try {
    const db = getDb();
    const row = getRow<DomainRow>(db, 'SELECT * FROM smtp_domains WHERE domain=?', domain);
    if (action === 'preview' || action === 'apply') {
      if (!db.prepare(`SELECT 1 FROM imap_accounts WHERE ${BLOCK_DOMAIN_SQL}=?`).get(domain)) throw new SetupFailure('domain');
      return c.json(await configure(domain, token, row, action === 'apply', confirmation));
    }
    if (!row) throw new SetupFailure('domain');
    if (action === 'verify') return c.json(await verify(row));
    if (confirm !== true) throw new SetupFailure('confirmation');
    if (action === 'detach') return c.json(await detach(row, token));
    if (action !== 'disable') return c.json({ error: 'invalid' }, 400);
    db.prepare('UPDATE smtp_domains SET enabled=0, pending=0, probe=NULL, probe_until=NULL WHERE domain=?').run(domain);
    logActivity('blue', `SMTP subdomain issuance stopped for ${domain}`);
    return c.json({ ok: true });
  } catch (e) {
    const error = e instanceof SetupFailure ? e.message : 'network';
    if (action === 'apply' || action === 'detach') logActivity('rose', `SMTP ${domain}: ${action} ${error}`);
    return c.json({ error }, 409);
  } finally { busy.delete(domain); }
});
