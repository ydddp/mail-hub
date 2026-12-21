import { utcFields } from '../time.js';
import { Hono } from 'hono';
import { allRows, BLOCK_DOMAIN_SQL, buildSetClause, canonicalImapAddress, getDb, getRow, logActivity } from '../db.js';
import { inboundConfigured } from '../inbound-mail.js';
import { DOMAIN, workerSetup } from './worker-setup.js';
import { smtpBusy, smtpSetup } from './smtp-setup.js';
import { requireAdmin, type AdminEnv } from './admin.js';
import { domainDelivery, testImapConnection } from '../providers/imap.js';
import { evictClient } from '../providers/imap-core.js';
import { randomUUID } from 'crypto';

interface ImapAccountRow {
  id: string;
  host: string;
  port: number;
  user: string;
  password: string;
  domain: string;
  tls: number;
  delivery: string;
}

const PUBLIC_COLUMNS = `id, host, port, domain, user, status, tls, last_checked_at, created_at, delivery,
  (host != '' AND user != '' AND password != '') AS has_credentials`;

type PublicAccount = Omit<ImapAccountRow, 'password'> & {
  status: string; last_checked_at: string | null; created_at: string; has_credentials: number;
};

function publicAccount(row: PublicAccount) {
  const { has_credentials, ...account } = row;
  const delivery = domainDelivery(row.domain, row.delivery);
  if (delivery !== 'worker') return utcFields({ ...account, delivery }, 'created_at', 'last_checked_at');
  const domain = canonicalImapAddress(row.domain);
  const latest = getRow<{ created_at: string }>(getDb(), `SELECT created_at FROM inbound_messages
    WHERE substr(recipient, instr(recipient, '@') + 1) = ? ORDER BY created_at DESC LIMIT 1`, domain);
  return utcFields({ id: row.id, domain, delivery, status: row.status, last_received_at: latest?.created_at ?? null,
    created_at: row.created_at, canRestoreImap: Boolean(has_credentials) }, 'created_at', 'last_received_at');
}

function accountsForDomain(domain: string) {
  return allRows<{ id: string; delivery: string }>(getDb(),
    `SELECT id, delivery FROM imap_accounts WHERE ${BLOCK_DOMAIN_SQL} = ?`, canonicalImapAddress(domain));
}

export const imapRoutes = new Hono<AdminEnv>();

imapRoutes.use('/imap/*', requireAdmin);
imapRoutes.route('/imap/worker-setup', workerSetup);
imapRoutes.route('/imap/smtp', smtpSetup);

imapRoutes.get('/imap/accounts', (c) => {
  const db = getDb();
  const rows = allRows<PublicAccount>(db, `SELECT ${PUBLIC_COLUMNS} FROM imap_accounts ORDER BY created_at DESC`);
  return c.json({ accounts: rows.map(publicAccount), inboundConfigured: inboundConfigured() });
});

imapRoutes.get('/imap/accounts/:id', (c) => {
  const db = getDb();
  const row = getRow<PublicAccount>(db, `SELECT ${PUBLIC_COLUMNS} FROM imap_accounts WHERE id = ?`, c.req.param('id'));
  if (!row) return c.json({ error: 'Account not found' }, 404);
  return c.json({ account: publicAccount(row) });
});

imapRoutes.post('/imap/worker-domains', async (c) => {
  if (!inboundConfigured()) return c.json({ error: 'Inbound mail ingestion is not configured' }, 409);
  const body = await c.req.json().catch(() => null);
  const input: unknown = body?.domains;
  if (!Array.isArray(input) || !input.length || input.length > 500 ||
      (body.active !== undefined && typeof body.active !== 'boolean')) {
    return c.json({ error: 'Expected 1–500 domains and an optional boolean active' }, 400);
  }
  const domains = [...new Set(input.map(d => typeof d === 'string' ? d.trim().toLowerCase() : ''))];
  if (domains.some(d => !DOMAIN.test(d))) return c.json({ error: 'Invalid domain' }, 400);
  const db = getDb();
  const result = db.transaction(() => {
    const plan = domains.map(domain => ({ domain, rows: accountsForDomain(domain) }));
    if (plan.some(p => p.rows.length > 1)) return null;
    const insert = db.prepare(`INSERT INTO imap_accounts (id, domain, delivery, status, host, port, user, password, tls)
      VALUES (?, ?, 'worker', ?, '', 0, '', '', 0)`);
    const migrate = db.prepare(`UPDATE imap_accounts SET delivery = 'worker', domain = ? WHERE id = ?`);
    const migrated: string[] = [];
    let added = 0;
    for (const { domain, rows: [existing] } of plan) {
      if (!existing) {
        insert.run(randomUUID(), domain, body.active === false ? 'inactive' : 'active');
        added++;
      } else if (existing.delivery !== 'worker') {
        migrate.run(domain, existing.id);
        migrated.push(existing.id);
      }
    }
    return { added, migrated };
  }).immediate();
  if (!result) return c.json({ error: 'Multiple IMAP accounts share a domain; resolve the conflict before importing' }, 409);
  for (const id of result.migrated) evictClient(`imap:${id}`);
  const { added, migrated } = result;
  if (added || migrated.length) logActivity('green', `Worker domains: ${added} added, ${migrated.length} migrated`);
  return c.json({ added, migrated: migrated.length, unchanged: domains.length - added - migrated.length });
});

imapRoutes.post('/imap/accounts', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const { host, port = 993, user, password, domain, tls = 1 } = body;

  if (!host || !user || !password || typeof domain !== 'string' || !domain.trim()) {
    return c.json({ error: 'Missing required fields: host, user, password, domain' }, 400);
  }
  if (domainDelivery(domain, 'auto') === 'worker' || accountsForDomain(domain).some(a => a.delivery === 'worker')) {
    return c.json({ error: 'Domain uses Worker delivery' }, 409);
  }

  const db = getDb();
  const id = randomUUID();
  db.prepare(
    `INSERT INTO imap_accounts (id, host, port, user, password, domain, tls) VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(id, host, port, user, password, domain, tls ? 1 : 0);

  logActivity('green', `Added IMAP account ${user}@${host} for domain ${domain}`);
  return c.json({ account: { id, host, port, user, domain, tls, status: 'active' } }, 201);
});

imapRoutes.put('/imap/accounts/:id', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const db = getDb();
  const existing = getRow<PublicAccount>(db, `SELECT ${PUBLIC_COLUMNS} FROM imap_accounts WHERE id = ?`, c.req.param('id'));
  if (!existing) return c.json({ error: 'Account not found' }, 404);
  if (!body || typeof body !== 'object' || (body.status !== undefined && !['active','inactive'].includes(body.status))) {
    return c.json({ error: 'Invalid account update' }, 400);
  }
  if (body.delivery !== undefined) {
    if (body.delivery !== 'imap' || Object.keys(body).length !== 1) return c.json({ error: 'Use worker-domains to switch to Worker' }, 400);
    if (!existing.has_credentials) return c.json({ error: 'No saved IMAP account' }, 409);
    db.prepare(`UPDATE imap_accounts SET delivery = 'imap' WHERE id = ?`).run(existing.id);
    logActivity('blue', `Restored IMAP delivery for ${existing.domain}`);
    return c.json({ ok: true });
  }
  if (domainDelivery(existing.domain, existing.delivery) === 'worker' && Object.keys(body).some(k => k !== 'status')) {
    return c.json({ error: 'Worker domains only support status changes' }, 409);
  }
  if (body.domain !== undefined && (smtpBusy(existing.domain) || db.prepare('SELECT 1 FROM smtp_domains WHERE domain=?').get(canonicalImapAddress(existing.domain)))) {
    return c.json({ error: 'Detach SMTP before renaming the domain' }, 409);
  }
  if (body.domain !== undefined && (typeof body.domain !== 'string' || !body.domain.trim() ||
      domainDelivery(body.domain, existing.delivery) === 'worker' || accountsForDomain(body.domain).some(a => a.delivery === 'worker'))) {
    return c.json({ error: 'Invalid or Worker-managed domain' }, 409);
  }
  const clause = buildSetClause(body, {
    host: (v) => v,
    user: (v) => v,
    password: (v) => v,
    domain: (v) => v,
    port: (v) => v,
    tls: (v) => (v ? 1 : 0),
    status: (v) => v,
  });
  if (!clause) return c.json({ error: 'No fields to update' }, 400);
  const params = [...clause.params, c.req.param('id')];
  db.prepare(`UPDATE imap_accounts SET ${clause.setClause} WHERE id = ?`).run(...params);
  evictClient(`imap:${c.req.param('id')}`);
  logActivity('blue', `Updated IMAP account ${c.req.param('id')}`);

  return c.json({ ok: true });
});

imapRoutes.delete('/imap/accounts/:id', (c) => {
  const db = getDb();
  const existing = getRow<{domain:string}>(db, `SELECT domain FROM imap_accounts WHERE id = ?`, c.req.param('id'));
  if (!existing) return c.json({ error: 'Account not found' }, 404);

  if (smtpBusy(existing.domain) || db.prepare('SELECT 1 FROM smtp_domains WHERE domain=?').get(canonicalImapAddress(existing.domain))) {
    return c.json({ error: 'Detach SMTP before removing the domain' }, 409);
  }
  db.prepare(`DELETE FROM imap_accounts WHERE id = ?`).run(c.req.param('id'));
  evictClient(`imap:${c.req.param('id')}`);
  logActivity('rose', `Removed IMAP account ${c.req.param('id')}`);
  return c.json({ ok: true });
});

imapRoutes.post('/imap/accounts/:id/test', async (c) => {
  const db = getDb();
  const row = getRow<ImapAccountRow>(
    db,
    `SELECT id, host, port, user, password, domain, tls, delivery FROM imap_accounts WHERE id = ?`,
    c.req.param('id'),
  );
  if (!row) return c.json({ error: 'Account not found' }, 404);

  if (domainDelivery(row.domain, row.delivery) === 'worker') return c.json({ error: 'Worker delivery does not use IMAP' }, 409);
  const result = await testImapConnection({
    id: row.id,
    host: row.host,
    port: row.port,
    user: row.user,
    password: row.password,
    domain: row.domain,
    tls: row.tls,
    status: 'active',
  });

  db.prepare(`UPDATE imap_accounts SET last_checked_at = datetime('now') WHERE id = ?`).run(row.id);

  if (result.ok) {
    logActivity('green', `IMAP connection test OK for ${row.user}@${row.host}`);
  } else {
    logActivity('rose', `IMAP connection test FAILED for account ${row.id}`);
  }

  return c.json(result);
});

imapRoutes.get('/imap/stats', (c) => {
  const db = getDb();
  const total = getRow<{ c: number }>(db, `SELECT COUNT(*) AS c FROM imap_accounts`)?.c ?? 0;
  const active = getRow<{ c: number }>(db, `SELECT COUNT(*) AS c FROM imap_accounts WHERE status = 'active'`)?.c ?? 0;
  return c.json({ total, active });
});
