import { Hono } from 'hono';
import { acceptsInboundKey, inboundConfigured, ingestInboundMail } from '../inbound-mail.js';
import { errorMessage } from '../errors.js';
import type { AdminEnv } from './admin.js';
import { canonicalImapAddress, getDb, getRow, IMAP_ADDRESS_KEY_SQL } from '../db.js';
import { SMTP_BASE } from '../subdomains.js';
import { secureCompare } from '../crypto.js';
import { DOMAIN } from './worker-setup.js';
import { parseInboxStartTimestamp } from '../inbox-lifecycle.js';
import { setTimeout as delay } from 'node:timers/promises';

const INBOUND_BODY_LIMIT_BYTES = 25 * 1024 * 1024;

async function readBodyWithinLimit(request: Request, limit = INBOUND_BODY_LIMIT_BYTES): Promise<Uint8Array | null> {
  const declared = Number(request.headers.get('content-length'));
  if (declared > limit) return null;
  if (!request.body) return new Uint8Array();

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      void reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }

  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

export const inboundRoutes = new Hono<AdminEnv>();

function smtpLease(address: string) {
  const db = getDb();
  const lease = getRow<{ id: string }>(db, `SELECT id FROM inboxes WHERE provider='imap' AND status='active'
    AND ${IMAP_ADDRESS_KEY_SQL}=? AND api_base=? AND datetime(expires_at)>datetime('now')
    AND NOT EXISTS (SELECT 1 FROM imap_ambiguous_leases q WHERE q.inbox_id=inboxes.id)`, address, SMTP_BASE);
  if (lease) return lease.id;
  if (address.startsWith('mh-check-') && db.prepare(`SELECT 1 FROM smtp_domains WHERE probe=? AND probe_until>datetime('now')`).get(address)) return 'probe';
}

inboundRoutes.use('/smtp/*', async (c, next) => {
  const secret = process.env.SMTP_GATEWAY_SECRET;
  if (!secret || secret.length < 32 || !secureCompare(secret, c.req.header('X-SMTP-Secret') ?? '')) return c.body(null, 401);
  await next();
});
inboundRoutes.post('/smtp/heartbeat', c => {
  const mx = c.req.header('X-SMTP-MX') ?? '';
  if (!DOMAIN.test(mx)) return c.body(null, 400);
  getDb().prepare(`INSERT INTO smtp_gateway (id,mx,seen_at) VALUES (1,?,datetime('now'))
    ON CONFLICT(id) DO UPDATE SET mx=excluded.mx, seen_at=excluded.seen_at`).run(mx);
  return c.body(null, 204);
});
inboundRoutes.post('/smtp/recipient', c => {
  const lease = smtpLease(canonicalImapAddress(c.req.header('X-Inbound-To') ?? ''));
  return lease ? c.json({ lease }) : c.body(null, 404);
});
inboundRoutes.post('/smtp/deliver', async c => {
  const recipient = canonicalImapAddress(c.req.header('X-Inbound-To') ?? '');
  const lease = c.req.header('X-SMTP-Lease');
  if (!lease || smtpLease(recipient) !== lease) return c.body(null, 409);
  const raw = await readBodyWithinLimit(c.req.raw, 5 * 1024 * 1024);
  if (!raw) return c.body(null, 413);
  if (!raw.length) return c.body(null, 400);
  const db = getDb();
  if (lease === 'probe') {
    const ok = db.prepare(`UPDATE smtp_domains SET verified_at=datetime('now'), probe=NULL, probe_until=NULL
      WHERE probe=? AND probe_until>datetime('now')`).run(recipient).changes;
    return ok ? c.json({ ok: true }) : c.body(null, 409);
  }
  try {
    // SQLite rounds arrivals to seconds. Hold a same-second delivery until the
    // existing strict tenant boundary opens, then revalidate before committing.
    const row = getRow<{ created_at: string }>(db, 'SELECT created_at FROM inboxes WHERE id=?', lease);
    const wait = parseInboxStartTimestamp(row?.created_at) - Date.now();
    if (wait > 1100) return c.body(null, 503);
    if (wait > 0) await delay(wait + 5);
    const result = await ingestInboundMail(raw, { envelopeTo: recipient, envelopeFrom: c.req.header('X-Inbound-From'),
      smtpLeaseId: lease, acceptRecipient: address => smtpLease(address) === lease });
    if (!result.duplicate) db.prepare(`UPDATE smtp_gateway SET received=CASE WHEN received_day=date('now') THEN received+1 ELSE 1 END,
      received_day=date('now') WHERE id=1`).run();
    return c.json({ ok: true });
  } catch (error) {
    return c.body(null, errorMessage(error) === 'Recipient lease changed' ? 409 : 503);
  }
});

inboundRoutes.post('/inbound-mail', async (c) => {
  if (!inboundConfigured()) {
    return c.json({ error: 'Inbound mail ingestion is not configured' }, 503);
  }

  const suppliedSecret = c.req.header('X-Mail-Hub-Secret') || '';
  if (!acceptsInboundKey(suppliedSecret)) {
    return c.json({ error: 'Unauthorized' }, 401);
  }

  const envelopeTo = c.req.header('X-Inbound-To') || '';
  if (!envelopeTo) return c.json({ error: 'Missing X-Inbound-To header' }, 400);

  try {
    const raw = await readBodyWithinLimit(c.req.raw);
    if (!raw) return c.json({ error: `Request body exceeds the ${INBOUND_BODY_LIMIT_BYTES}-byte limit` }, 413);
    if (raw.byteLength === 0) return c.json({ error: 'Inbound message body is empty' }, 400);
    const result = await ingestInboundMail(raw, {
      envelopeTo,
      acceptRecipient: address => !smtpLease(address),
      envelopeFrom: c.req.header('X-Inbound-From') || undefined,
      sourceMessageId: c.req.header('X-Inbound-Message-Id') || undefined,
    });
    return c.json({ ok: true, ...result }, 200);
  } catch (error) {
    const message = errorMessage(error);
    if (message === 'Recipient lease changed') return c.body(null, 409);
    if (/^Invalid inbound envelope recipient$|^Inbound message was not stored$/.test(message)) {
      return c.json({ error: message }, 400);
    }
    return c.json({ error: 'Failed to parse inbound message' }, 422);
  }
});
