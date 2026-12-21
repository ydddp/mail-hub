import { parseTimestamp, toUtcIso, utcFields, utcMessage } from '../time.js';
import { Hono } from 'hono';
import type { Context } from 'hono';
import type Database from 'better-sqlite3';
import { dispatch, getDomainAtLevel } from '../dispatcher.js';
import { registry } from '../providers/registry.js';
import { rateLimiter } from '../rate-limiter.js';
import { extractCodes } from '../code-extractor.js';
import { allRows, BLOCK_DOMAIN_SQL, bumpServiceReported, getDb, getRow, getSetting, insertDomainBlock, logActivity, OUTLOOK_AUTH_EMAIL_SQL, type ReportOutcome } from '../db.js';
import { isMessageWithinInboxLifetime, parseInboxTimestamp, parseStoredInbox, releaseClosedYydsInbox, releaseInboxResources, rowToInboxData, type StoredInboxRow } from '../inbox-lifecycle.js';
import type { BaseProvider, MailboxScanControl, MailboxScanMeta, Message, MessageDetail } from '../providers/base.js';
import { MESSAGE_RECIPIENTS, PROVIDER } from '../providers/base.js';
import { stripPlusTag } from '../providers/outlook.js';
import { assertImapInboxReadable, inboxDelivery } from '../providers/imap.js';
import { canonicalBlockDomain, foldAsciiCase } from '../mail-address.js';
import { currentReadBudget, readDelay, runReadOperation, withReadBudget } from '../read-budget.js';
import type { AdminEnv } from './admin.js';
import { createLogger } from '../logger.js';
import { errorMessage, httpStatus, ImapAddressConflictError, InvalidImapUsernameError, MessageNotFoundError, retryAfterHeader } from '../errors.js';
import { parseClampedInt } from '../utils.js';
import { getInboundMessage, INBOUND_MESSAGE_ID_PREFIX, listInboundMessages } from '../inbound-mail.js';

import { SubdomainError } from '../subdomains.js';

const log = createLogger('inbox-route');

type AppContext = Context<AdminEnv>;
type QueryParam = string | number | null;

interface InboxDataRow {
  id: string;
  provider: string;
  address: string;
  auth_data: string;
  api_base: string | null;
  status?: string;
  created_at?: string;
  closed_at?: string | null;
  expires_at?: string | null;
  owner_key?: string | null;
}

const INBOX_READ_COLUMNS = 'id, provider, address, auth_data, api_base, status, created_at, closed_at, expires_at, owner_key';

function isInboxPollingOpen(row: InboxDataRow): boolean {
  if (row.status === 'closed') return false;
  return [row.closed_at, row.expires_at].every((value) => {
    const end = parseInboxTimestamp(value);
    return !end || end > Date.now();
  });
}

function checkAutoBlock(db: Database.Database, service: string | undefined, provider: string, domain: string | undefined): { service: string; domain: string; rule: number }[] {
  const canonicalDomain = canonicalBlockDomain(domain ?? '');
  if (!service || !canonicalDomain) return [];

  db.prepare(`INSERT INTO fail_log (service, provider, domain) VALUES (?, ?, ?)`).run(service, provider, canonicalDomain);

  const rules = allRows<{ id: number; service: string; provider: string; threshold: number; window_hours: number; scope: string; domain_level: number }>(
    db,
    `SELECT id, service, provider, threshold, window_hours, scope, domain_level FROM block_rules WHERE enabled = 1`,
  );

  const blocked: { service: string; domain: string; rule: number }[] = [];
  for (const rule of rules) {
    const { id: ruleId, service: ruleSvc, provider: ruleProv, threshold, window_hours: windowHours, scope, domain_level: domainLevel } = rule;
    if (ruleSvc !== '*' && ruleSvc !== service) continue;
    if (ruleProv !== '*' && ruleProv !== provider) continue;

    const normDomain = getDomainAtLevel(canonicalDomain, domainLevel);

    let countSql = `SELECT COUNT(*) AS count FROM fail_log WHERE datetime(reported_at) > datetime('now', ?)`;
    const countParams: QueryParam[] = [`-${windowHours} hours`];
    countSql += ` AND (${BLOCK_DOMAIN_SQL} = ? OR ${BLOCK_DOMAIN_SQL} LIKE ? ESCAPE '\\')`;
    countParams.push(normDomain, `%.${normDomain.replace(/[%_\\]/g, '\\$&')}`);
    if (ruleSvc !== '*') {
      countSql += ` AND service = ?`;
      countParams.push(ruleSvc);
    } else if (scope !== 'global') {
      countSql += ` AND service = ?`;
      countParams.push(service);
    }
    if (ruleProv !== '*') {
      countSql += ` AND provider = ?`;
      countParams.push(ruleProv);
    }

    const countRow = getRow<{ count: number }>(db, countSql, ...countParams) ?? { count: 0 };
    const count = countRow.count;

    if (count >= threshold) {
      const svcToBlock = ruleSvc !== '*' ? ruleSvc : (scope === 'global' ? '*' : service);
      const reason = `Auto-block: rule#${ruleId}, ${count} failures/${windowHours}h` + (scope === 'global' ? ' (global)' : '');
      try {
        if (insertDomainBlock(db, svcToBlock, normDomain, provider, reason)) {
          blocked.push({ service: svcToBlock, domain: normDomain, rule: ruleId as number });
        }
      } catch (error) {
        log.warn('failed to insert auto-block record', { service: svcToBlock, domain: normDomain, provider, error: error });
      }
    }
  }
  return blocked;
}

export const inboxRoutes = new Hono<AdminEnv>();
inboxRoutes.use('/inbox/:id/messages*', async (c, next) => {
  return withReadBudget({ deadline: Date.now() + 60_000, signal: c.req.raw.signal, requestId: c.res.headers.get('X-Request-Id') ?? undefined }, next);
});

function addOwnerScope(c: AppContext, sql: string, params: QueryParam[] = []): { sql: string; params: QueryParam[] } {
  if (c.get('isAdmin')) return { sql, params };
  return { sql: `${sql} AND owner_key = ?`, params: [...params, c.get('apiKey')] };
}

function getInboxRow<T extends object>(c: AppContext, id: string, columns: string): T | undefined {
  const db = getDb();
  const scoped = addOwnerScope(c, `SELECT ${columns} FROM inboxes WHERE id = ?`, [id]);
  return getRow<T>(db, scoped.sql, ...scoped.params);
}

/**
 * The Outlook account behind an inbox. With plus addressing the inbox address
 * is `local+tag@domain` while the account row is keyed on `local@domain`, so
 * `auth_data.email` — written by the provider and holding the account identity
 * verbatim — is the authoritative source. Falls back to the stripped address
 * for rows written before that field existed.
 */
function accountEmailForInbox(db: Database.Database, c: AppContext, id: string, address: string): string {
  const scoped = addOwnerScope(c, `SELECT ${OUTLOOK_AUTH_EMAIL_SQL} AS email FROM inboxes WHERE id = ?`, [id]);
  const row = getRow<{ email: string | null }>(db, scoped.sql, ...scoped.params);
  return row?.email || stripPlusTag(address);
}

class PollRateLimitError extends Error {
  retryAfter: string | null;

  constructor(
    readonly providerName: string,
    retryAfter: string | null
  ) {
    super(`Poll rate limit exceeded for provider '${providerName}'`);
    this.retryAfter = retryAfter;
  }
}

/** Charge each tenant-initiated provider read, including cached/failed details. */
async function readProvider<T>(providerName: string, read: () => Promise<T>): Promise<T> {
  if (!rateLimiter.isPollAvailable(providerName)) {
    throw new PollRateLimitError(providerName, rateLimiter.getPollStatus(providerName).nextAvailableAt);
  }
  rateLimiter.recordPoll(providerName);
  return runReadOperation({}, read);
}

async function readMessages(providerName: string, provider: BaseProvider, row: InboxDataRow, purpose: 'list' | 'latest'): Promise<Message[]> {
  if (row.provider === PROVIDER.IMAP) {
    const mode = inboxDelivery(row.address, row.api_base);
    if (mode !== 'imap') {
      assertImapInboxReadable(rowToInboxData(row));
      const messages = listInboundMessages(row.address, row, purpose === 'latest');
      if (mode === 'worker' || messages.length > 0) return messages;
    }
  }
  return readProvider(providerName, () => provider.getMessages(rowToInboxData(row)));
}

async function readMessage(providerName: string, provider: BaseProvider, row: InboxDataRow, messageId: string): Promise<MessageDetail> {
  if (providerName === PROVIDER.IMAP) {
    assertImapInboxReadable(rowToInboxData(row));
    if (messageId.startsWith(INBOUND_MESSAGE_ID_PREFIX)) {
      const local = getInboundMessage(row.address, messageId);
      if (!local) throw new MessageNotFoundError();
      return local;
    }
    if (inboxDelivery(row.address, row.api_base) === 'worker') throw new MessageNotFoundError();
  }
  return readProvider(providerName, () => provider.getMessage(rowToInboxData(row), messageId));
}

function pollRateLimitResponse(c: AppContext, e: PollRateLimitError, scan?: Record<string, unknown>) {
  return c.json({
    error: e.message,
    provider: e.providerName,
    retryAfter: e.retryAfter,
    ...(scan ? { scan } : {}),
  }, 429);
}

function readFailureResponse(c: AppContext, error: unknown, scan?: Record<string, unknown>) {
  log.warn('mailbox read failed', { requestId: currentReadBudget()?.requestId, error });
  const extra = scan ? { scan } : {};
  if (error instanceof PollRateLimitError) return pollRateLimitResponse(c, error, scan);
  if (error instanceof MessageNotFoundError) return c.json({ error: 'Message not found', ...extra }, 404);
  // Upstream authentication failure describes our provider credential, not the
  // tenant's own authentication. Only upstream throttling keeps its status.
  if (httpStatus(error, 0) === 429) {
    const retryAfter = retryAfterHeader(error);
    if (retryAfter !== undefined) c.header('Retry-After', retryAfter);
    return c.json({ error: errorMessage(error), ...extra }, 429);
  }
  return c.json({ error: errorMessage(error), ...extra }, 502);
}

function emptyCodeResponse(c: AppContext) {
  return c.json({ codes: [], email: null, messageId: null, receivedAt: null });
}

inboxRoutes.post('/inbox', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  if (!body.for || typeof body.for !== 'string' || !body.for.trim()) {
    return c.json({ error: 'Missing required field: for' }, 400);
  }
  try {
    const result = await dispatch({
      for: body.for,
      provider: body.provider,
      domain: body.domain,
      subdomain: body.subdomain,
      subdomainMode: body.subdomainMode,
      subdomainReuse: body.subdomainReuse,
      subdomainMaxUses: body.subdomainMaxUses,
      subdomainRatio: body.subdomainRatio,
      ...(Object.hasOwn(body, 'username') ? { username: body.username } : {}),
      account: body.account,
      alias: body.alias === true,
      duration: body.duration,
      needPolling: body.needPolling,
      ownerKey: c.get('isAdmin') ? undefined : c.get('apiKey'),
    });
    logActivity('green', `Created inbox ${result.address} (${result.provider}${body.for ? ', ' + body.for : ''})`);
    return c.json(result, 201);
  } catch (e) {
    if (e instanceof SubdomainError) return c.json({ error: e.message }, e.status);
    if (e instanceof ImapAddressConflictError) return c.json({ error: e.message }, 409);
    if (e instanceof InvalidImapUsernameError) return c.json({ error: e.message }, 400);
    const msg = errorMessage(e);
    const upstreamStatus = httpStatus(e, 0);
    const status = upstreamStatus === 429 || msg.includes('rate-limit') || msg.includes('rate limited') ? 429
      : msg.includes('not found') || msg.includes('not available') || msg.includes('example domain') ? 400
      : 503;
    return c.json({ error: msg }, status);
  }
});

inboxRoutes.get('/inboxes', (c) => {
  const db = getDb();
  const status = c.req.query('status');
  const provider = c.req.query('provider');
  const forService = c.req.query('for');
  const query = c.req.query('q')?.trim().slice(0, 200);

  const filters: string[] = [];
  const params: QueryParam[] = [];
  if (status) {
    filters.push('status = ?');
    params.push(status);
  }
  if (provider) {
    filters.push('provider = ?');
    params.push(provider);
  }
  if (forService) {
    filters.push('target_service = ?');
    params.push(forService);
  }
  if (query) {
    const escaped = query.replace(/[\\%_]/g, '\\$&');
    filters.push(`(id LIKE ? ESCAPE '\\' OR address LIKE ? ESCAPE '\\' OR provider LIKE ? ESCAPE '\\' OR target_service LIKE ? ESCAPE '\\')`);
    const pattern = `%${escaped}%`;
    params.push(pattern, pattern, pattern, pattern);
  }
  if (!c.get('isAdmin')) {
    filters.push('owner_key = ?');
    params.push(c.get('apiKey'));
  }

  // A bare COUNT(*) lets SQLite count index pages instead of visiting each row.
  const where = filters.length ? ` WHERE ${filters.join(' AND ')}` : '';
  const total = getRow<{ total: number }>(db, `SELECT COUNT(*) AS total FROM inboxes${where}`, ...params)!.total;

  const page = parseClampedInt(c.req.query('page'), 1, 1, Number.MAX_SAFE_INTEGER);
  const pageSize = parseClampedInt(c.req.query('pageSize'), 50, 1, 100);
  const rows = allRows(db, `SELECT id, provider, address, target_service, created_at, expires_at, status
    FROM inboxes${where} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`, ...params, pageSize, (page - 1) * pageSize);

  return c.json({ inboxes: rows.map((row) => utcFields(row, 'created_at', 'expires_at')), page, pageSize, total });
});

inboxRoutes.get('/inbox-history', (c) => {
  if (!c.get('isAdmin')) return c.json({ error: 'Admin access required' }, 403);
  const db = getDb();
  const query = c.req.query('q')?.trim().slice(0, 200);
  const provider = c.req.query('provider');
  const forService = c.req.query('for');
  const filters: string[] = [];
  const params: QueryParam[] = [];
  if (provider) { filters.push('provider = ?'); params.push(provider); }
  if (forService) { filters.push('target_service = ?'); params.push(forService); }
  if (query) {
    const escaped = query.replace(/[\\%_]/g, '\\$&');
    filters.push(`(inbox_id LIKE ? ESCAPE '\\' OR address LIKE ? ESCAPE '\\' OR provider LIKE ? ESCAPE '\\' OR target_service LIKE ? ESCAPE '\\')`);
    const pattern = `%${escaped}%`;
    params.push(pattern, pattern, pattern, pattern);
  }
  const where = filters.length ? ` WHERE ${filters.join(' AND ')}` : '';
  const total = getRow<{ total: number }>(db, `SELECT COUNT(*) AS total FROM inbox_history${where}`, ...params)!.total;
  const page = parseClampedInt(c.req.query('page'), 1, 1, Number.MAX_SAFE_INTEGER);
  const pageSize = parseClampedInt(c.req.query('pageSize'), 50, 1, 100);
  const rows = allRows(db, `SELECT inbox_id, provider, address, target_service, created_at, closed_at, expires_at, archived_at
    FROM inbox_history${where} ORDER BY archived_at DESC, inbox_id DESC LIMIT ? OFFSET ?`, ...params, pageSize, (page - 1) * pageSize);
  return c.json({ inboxes: rows.map((row) => utcFields(row, 'created_at', 'closed_at', 'expires_at', 'archived_at')), page, pageSize, total });
});

inboxRoutes.get('/inbox/:id', (c) => {
  const id = c.req.param('id');
  const row = getInboxRow(c, id, 'id, provider, address, target_service, owner_key, created_at, expires_at, status');
  if (!row) return c.json({ error: 'Inbox not found' }, 404);
  return c.json(utcFields(row, 'created_at', 'expires_at'));
});

inboxRoutes.get('/inbox/:id/messages', async (c) => {
  const id = c.req.param('id');
  const row = getInboxRow<InboxDataRow>(c, id, INBOX_READ_COLUMNS);
  if (!row) {
    return c.json({ error: 'Inbox not found' }, 404);
  }

  const { provider: providerName, address } = row;

  const provider = registry.get(providerName);
  if (!provider) return c.json({ error: `Provider '${providerName}' not available` }, 500);

  if (!provider.meta.features.pollInbox) {
    return c.json({
      error: 'This provider does not support inbox polling',
      address,
      provider: providerName,
    }, 400);
  }

  try {
    const messages = await readMessages(providerName, provider, row, 'list');
    const current = getInboxRow<InboxDataRow>(c, id, INBOX_READ_COLUMNS);
    if (!current) return c.json({ error: 'Inbox not found' }, 404);
    const own = messages.map(utcMessage).filter((m) => isMessageWithinInboxLifetime(m.receivedAt, current));
    // Only Outlook has one lease per mailbox, so its UI may link to the
    // account's history. Use the current row for that metadata too.
    const accountEmail = current.provider === PROVIDER.OUTLOOK
      ? (rowToInboxData(current).authData.email || stripPlusTag(current.address))
      : undefined;
    return c.json({ messages: own, status: current.status, address: current.address, provider: current.provider, accountEmail });
  } catch (e) {
    if (!getInboxRow<InboxDataRow>(c, id, INBOX_READ_COLUMNS)) return c.json({ error: 'Inbox not found' }, 404);
    return readFailureResponse(c, e);
  }
});

inboxRoutes.get('/inbox/:id/messages/:mid', async (c) => {
  const id = c.req.param('id');
  const mid = c.req.param('mid');
  const row = getInboxRow<InboxDataRow>(c, id, INBOX_READ_COLUMNS);
  if (!row) {
    return c.json({ error: 'Inbox not found' }, 404);
  }

  const { provider: providerName } = row;
  const provider = registry.get(providerName);
  if (!provider) return c.json({ error: `Provider '${providerName}' not available` }, 500);

  try {
    const message = utcMessage(await readMessage(providerName, provider, row, mid));
    const current = getInboxRow<InboxDataRow>(c, id, INBOX_READ_COLUMNS);
    if (!current) return c.json({ error: 'Inbox not found' }, 404);
    // The id came from a listing we already filtered, but ids are guessable on
    // some providers and a shared mailbox would happily serve the previous
    // tenant's message. Re-check the boundary on the detail path too.
    if (!isMessageWithinInboxLifetime(message.receivedAt, current)) {
      return c.json({ error: 'Message not found' }, 404);
    }
    return c.json(message);
  } catch (e) {
    if (!getInboxRow<InboxDataRow>(c, id, INBOX_READ_COLUMNS)) return c.json({ error: 'Inbox not found' }, 404);
    return readFailureResponse(c, e);
  }
});

inboxRoutes.get('/inbox/:id/code', async (c) => {
  const id = c.req.param('id');
  const wait = c.req.query('wait') === 'true';
  const selection = c.req.query('selection') ?? 'latest';
  if (selection !== 'latest' && selection !== 'matching') {
    return c.json({ error: 'Invalid selection parameter' }, 400);
  }
  const timeoutParam = c.req.query('timeout') ?? '60';
  const requestedTimeout = Number(timeoutParam);
  if (!/^\d+$/.test(timeoutParam) || !Number.isFinite(requestedTimeout) || requestedTimeout <= 0) {
    return c.json({ error: 'Invalid timeout parameter' }, 400);
  }
  const timeout = Math.min(requestedTimeout, 120);
  const typeFilter = c.req.query('type');
  const excludedIds = c.req.queries('excludeMessageId') ?? [];
  if (excludedIds.length > 20 || excludedIds.some(value => value.length > 2048)
    || excludedIds.reduce((bytes, value) => bytes + Buffer.byteLength(value, 'utf8'), 0) > 8192) {
    return c.json({ error: 'Invalid excludeMessageId parameter' }, 400);
  }
  const excluded = new Set(excludedIds);
  if (selection === 'matching' && typeFilter !== undefined && !['numeric', 'alphanumeric', 'link'].includes(typeFilter)) {
    return c.json({ error: 'Invalid type parameter' }, 400);
  }
  const sinceParam = c.req.query('since');
  let sinceTimestamp: number | undefined;
  if (sinceParam) {
    sinceTimestamp = /^\d+$/.test(sinceParam) ? Number(sinceParam) : parseTimestamp(sinceParam);
    if (!Number.isFinite(sinceTimestamp)) {
      return c.json({ error: 'Invalid since parameter' }, 400);
    }
  }

  let row = getInboxRow<InboxDataRow>(c, id, INBOX_READ_COLUMNS);
  if (!row) {
    return c.json({ error: 'Inbox not found' }, 404);
  }

  const { provider: providerName } = row;
  if (selection === 'matching' && providerName !== PROVIDER.OUTLOOK) {
    return c.json({ error: 'Matching selection is only supported for Outlook' }, 400);
  }
  const provider = registry.get(providerName);
  if (!provider || !provider.meta.features.pollInbox) {
    return c.json({ error: 'Inbox polling not supported for this provider' }, 400);
  }

  function filterNew(msgs: Message[], current: InboxDataRow): Message[] {
    return msgs.filter(m => {
      if (excluded.has(m.id)) return false;
      if (!isMessageWithinInboxLifetime(m.receivedAt, current)) return false;
      if (sinceTimestamp === undefined) return true;
      // `since` is an explicit "strictly newer than" cursor from the caller, so
      // an undated message cannot satisfy it.
      if (!m.receivedAt) return false;
      const receivedAt = parseTimestamp(m.receivedAt);
      if (!Number.isFinite(receivedAt)) return false;
      return receivedAt > sinceTimestamp;
    });
  }

  function sortNewest(msgs: Message[]): Message[] {
    return msgs.slice().sort((a, b) => {
      const ta = a.receivedAt ? (parseTimestamp(a.receivedAt) || 0) : 0;
      const tb = b.receivedAt ? (parseTimestamp(b.receivedAt) || 0) : 0;
      return tb - ta;
    });
  }

  const deadline = Date.now() + timeout * 1000;
  const initialRow = row;
  return withReadBudget({ deadline, signal: c.req.raw.signal, requestId: c.res.headers.get('X-Request-Id') ?? undefined }, async () => {
    let row: InboxDataRow | undefined = initialRow;
    if (selection === 'matching') {
      const initial = row;
      const accountEmail = rowToInboxData(initial).authData.email || stripPlusTag(initial.address);
      const alias = foldAsciiCase(initial.address) !== foldAsciiCase(accountEmail);
      const checkedIds = new Set<string>();
      let checked = 0;
      let complete = false;
      let scan: MailboxScanMeta | undefined = provider.scanMessages ? {
        scope: 'inbox_and_junk', pages: 0, metadata: 0, complete: false,
        truncated: true, partial: false, folders: [],
      } : undefined;
      const budget = { pages: 0, metadata: 0 };
      type ScanReason = 'matched' | 'window_exhausted' | 'scan_limit' | 'timeout';
      const metadata = (reason: ScanReason | 'error', windowComplete: boolean, interrupted = false) => ({
        ...scan, ...(scan ? { pages: budget.pages, metadata: budget.metadata, partial: interrupted || scan.partial } : {}),
        checked, complete: windowComplete, reason,
      });
      const empty = (reason: ScanReason, windowComplete = complete, interrupted = false) => c.json({
        codes: [], email: null, messageId: null, receivedAt: null,
        scan: metadata(reason, windowComplete, interrupted),
      });
      // A request is bound to its original owner/address/lease, even for an admin.
      // Provider credential freshness and To/Cc checks remain in the provider too.
      const checkpoint = () => {
        const current = getInboxRow<InboxDataRow>(c, id, INBOX_READ_COLUMNS);
        if (!current || current.owner_key !== initial.owner_key || current.provider !== initial.provider
          || current.address !== initial.address || current.auth_data !== initial.auth_data || current.created_at !== initial.created_at) {
          return { response: c.json({ error: 'Inbox not found' }, 404) };
        }
        const account = getRow<{ assigned_inbox_id: string | null }>(getDb(),
          'SELECT assigned_inbox_id FROM outlook_accounts WHERE email = ?', accountEmail);
        if (!isInboxPollingOpen(current) || account?.assigned_inbox_id !== id) {
          return { response: empty('window_exhausted', false, true) };
        }
        if (c.req.raw.signal.aborted || Date.now() >= deadline) return { response: empty('timeout', scan ? false : complete, true) };
        return { row: current };
      };
      const ownsRecipient = (message: Message, current: InboxDataRow) => !alias
        || !!message[MESSAGE_RECIPIENTS]?.some(address => foldAsciiCase(address) === foldAsciiCase(current.address));
      class ScanStopped extends Error {}
      const control: MailboxScanControl = {
        budget,
        progress(value) { scan = value; },
        checkpoint() { if (checkpoint().response) throw new ScanStopped(); },
        async run(operation) {
          control.checkpoint();
          const result = await runReadOperation({}, operation);
          control.checkpoint();
          return result;
        },
        read(operation) { return control.run(() => readProvider(providerName, operation)); },
      };
      const startTime = Date.now();
      while (true) {
        let state = checkpoint();
        if (state.response) return state.response;
        // A new list can introduce candidates, so completeness is unknown until
        // this awaited read and all of its unvisited details have been checked.
        complete = false;
        let listed: Message[];
        try {
          if (provider.scanMessages) {
            const result = await provider.scanMessages(rowToInboxData(state.row!), control);
            listed = result.messages;
            scan = result.scan;
          } else listed = await control.read(() => provider.getMessages(rowToInboxData(state.row!)));
        } catch (error) {
          if (error && typeof error === 'object' && 'scan' in error) scan = error.scan as MailboxScanMeta;
          state = checkpoint();
          if (state.response) return state.response;
          if (error instanceof ScanStopped) return empty('timeout', false, true);
          return readFailureResponse(c, error, scan ? metadata('error', false, true) : undefined);
        }
        state = checkpoint();
        if (state.response) return state.response;
        const candidates = [...new Map(filterNew(listed, state.row!).filter(message => ownsRecipient(message, state.row!))
          .map(message => [message.id, message])).values()].sort((a, b) => {
          const timeOrder = (parseTimestamp(b.receivedAt) || 0) - (parseTimestamp(a.receivedAt) || 0);
          return timeOrder || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
        });
        for (const candidate of candidates) {
          if (checkedIds.has(candidate.id)) continue;
          state = checkpoint();
          if (state.response) return state.response;
          if (checked >= 5) return empty('scan_limit', false);
          let detail: MessageDetail;
          checked++;
          try {
            detail = await control.read(() => provider.getMessage(rowToInboxData(state.row!), candidate.id, control));
          } catch (error) {
            state = checkpoint();
            if (state.response) return state.response;
            // A failed detail has not been checked successfully. Stop here rather
            // than extracting from its summary or hiding it with an older code.
            return readFailureResponse(c, error, scan ? metadata('error', false, true) : undefined);
          }
          state = checkpoint();
          if (state.response) return state.response;
          checkedIds.add(candidate.id);
          if (!filterNew([candidate, detail], state.row!).every(message => ownsRecipient(message, state.row!))
            || filterNew([candidate, detail], state.row!).length !== 2) continue;
          let codes = extractCodes({ subject: detail.subject, text: detail.text, html: detail.html });
          if (typeFilter) codes = codes.filter(code => code.type === typeFilter);
          if (codes.length) {
            state = checkpoint();
            if (state.response) return state.response;
            const recipientAddress = detail[MESSAGE_RECIPIENTS]?.some(address => foldAsciiCase(address) === foldAsciiCase(state.row!.address))
              ? state.row!.address : null;
            return c.json({
              codes,
              email: { from: detail.from, subject: detail.subject, recipientAddress },
              messageId: detail.id || candidate.id,
              receivedAt: toUtcIso(detail.receivedAt) || toUtcIso(candidate.receivedAt),
              scan: metadata('matched', candidates.every(message => checkedIds.has(message.id)) && (scan?.complete ?? true)),
            });
          }
        }
        complete = scan?.complete ?? true;
        state = checkpoint();
        if (state.response) return state.response;
        if (scan?.truncated || (scan && (budget.pages >= 5 || budget.metadata >= 100) && wait)) return empty('scan_limit', false);
        if (!wait) return empty('window_exhausted');
        const interval = Date.now() - startTime < 20000 ? 3000 : 5000;
        try { await control.run(() => readDelay(Math.min(interval, deadline - Date.now()))); }
        catch { const stopped = checkpoint(); return stopped.response ?? empty('timeout', false); }
        state = checkpoint();
        if (state.response) return state.response;
      }
    }
    let messages: Message[];
    try {
      messages = await readMessages(providerName, provider, row, 'latest');
    } catch (e) {
      row = getInboxRow<InboxDataRow>(c, id, INBOX_READ_COLUMNS);
      if (!row) return c.json({ error: 'Inbox not found' }, 404);
      if (c.req.raw.signal.aborted || !isInboxPollingOpen(row)) return emptyCodeResponse(c);
      return readFailureResponse(c, e);
    }

    row = getInboxRow<InboxDataRow>(c, id, INBOX_READ_COLUMNS);
    if (!row) return c.json({ error: 'Inbox not found' }, 404);
    messages = sortNewest(filterNew(messages, row));

    let lastPollFailure: { error: unknown } | undefined;
    if (wait && messages.length === 0) {
      const startTime = Date.now();
      while (Date.now() < deadline) {
        row = getInboxRow<InboxDataRow>(c, id, INBOX_READ_COLUMNS);
        if (!row) return c.json({ error: 'Inbox not found' }, 404);
        if (c.req.raw.signal.aborted || !isInboxPollingOpen(row)) return emptyCodeResponse(c);
        const elapsed = Date.now() - startTime;
        const interval = elapsed < 20000 ? 3000 : 5000;
        try { await readDelay(Math.min(interval, Math.max(0, deadline - Date.now()))); }
        catch { /* Recheck ownership/deletion before returning at the deadline. */ }
        row = getInboxRow<InboxDataRow>(c, id, INBOX_READ_COLUMNS);
        if (!row) return c.json({ error: 'Inbox not found' }, 404);
        if (c.req.raw.signal.aborted || !isInboxPollingOpen(row)) return emptyCodeResponse(c);
        if (Date.now() >= deadline) break;
        let polled: Message[] | undefined;
        try {
          polled = await readMessages(providerName, provider, row, 'latest');
          lastPollFailure = undefined;
        } catch (error) {
          lastPollFailure = { error };
        }
        row = getInboxRow<InboxDataRow>(c, id, INBOX_READ_COLUMNS);
        if (!row) return c.json({ error: 'Inbox not found' }, 404);
        // A waiting retry must stop as soon as its lease ends, even when it
        // returns historical mail. Bounded historical reads use the initial poll.
        if (c.req.raw.signal.aborted || !isInboxPollingOpen(row)) return emptyCodeResponse(c);
        if (lastPollFailure && (lastPollFailure.error instanceof PollRateLimitError || httpStatus(lastPollFailure.error, 0) === 429)) {
          return readFailureResponse(c, lastPollFailure.error);
        }
        if (polled) messages = sortNewest(filterNew(polled, row));
        if (messages.length > 0) break;
      }
    }

    if (c.req.raw.signal.aborted) return emptyCodeResponse(c);
    if (lastPollFailure) return readFailureResponse(c, lastPollFailure.error);
    if (messages.length === 0) return emptyCodeResponse(c);

    const latest = messages[0];
    let detail: MessageDetail;
    try {
      detail = await readMessage(providerName, provider, row, latest.id);
    } catch (error) {
      row = getInboxRow<InboxDataRow>(c, id, INBOX_READ_COLUMNS);
      if (!row) return c.json({ error: 'Inbox not found' }, 404);
      if (c.req.raw.signal.aborted || !isMessageWithinInboxLifetime(latest.receivedAt, row)) return emptyCodeResponse(c);
      if (error instanceof MessageNotFoundError) return emptyCodeResponse(c);
      if (error instanceof PollRateLimitError || httpStatus(error, 0) === 429) return readFailureResponse(c, error);
      if (currentReadBudget()?.signal?.aborted) return readFailureResponse(c, error);
      log.warn('failed to fetch message detail, using summary message', { inboxId: id, messageId: latest.id, error: error });
      detail = latest;
    }

    row = getInboxRow<InboxDataRow>(c, id, INBOX_READ_COLUMNS);
    if (!row) return c.json({ error: 'Inbox not found' }, 404);
    if (c.req.raw.signal.aborted) return emptyCodeResponse(c);
    if (!isMessageWithinInboxLifetime(latest.receivedAt, row) || !isMessageWithinInboxLifetime(detail.receivedAt, row)) {
      return emptyCodeResponse(c);
    }

    let codes = extractCodes({
      subject: detail.subject,
      text: detail.text,
      html: detail.html,
    });

    if (typeFilter) {
      codes = codes.filter((code) => code.type === typeFilter);
    }

    return c.json({
      codes,
      email: { from: detail.from, subject: detail.subject },
      messageId: detail.id || latest.id,
      receivedAt: toUtcIso(detail.receivedAt) || toUtcIso(latest.receivedAt),
    });
  });
});

inboxRoutes.delete('/inbox/:id', async (c) => {
  const id = c.req.param('id');
  const db = getDb();
  const claimParams: QueryParam[] = [id];
  let claimSql = `
    UPDATE inboxes
    SET status = 'closed', closed_at = datetime('now')
    WHERE id = ? AND status != 'closed'
  `;
  if (!c.get('isAdmin')) {
    claimSql += ` AND owner_key = ?`;
    claimParams.push(c.get('apiKey'));
  }
  claimSql += ` RETURNING id, provider, address, auth_data, api_base`;

  const row = db.transaction(() => {
    const claimed = getRow<StoredInboxRow>(db, claimSql, ...claimParams);
    if (claimed) releaseClosedYydsInbox(db, claimed);
    return claimed;
  })();
  if (!row) {
    const existing = getInboxRow<{ id: string }>(c, id, 'id');
    if (!existing) return c.json({ error: 'Inbox not found' }, 404);
    return c.json({ ok: true });
  }

  const inbox = parseStoredInbox(row);
  try {
    await releaseInboxResources(inbox, { deleteExternal: true });
  } catch (error) {
    log.warn('failed to release inbox resources on delete', { inboxId: id, provider: inbox.provider, error: error });
  }

  logActivity('amber', `Closed inbox ${inbox.address} (${inbox.provider})`);
  return c.json({ ok: true });
});

function parseReportOutcome(body: Record<string, unknown>): { outcome?: ReportOutcome; error?: string } {
  const rawOutcome = body.outcome;
  if (rawOutcome !== undefined && rawOutcome !== null && rawOutcome !== '') {
    if (rawOutcome !== 'success' && rawOutcome !== 'fail' && rawOutcome !== 'discard') {
      return { error: 'outcome must be one of: success, fail, discard' };
    }
    if (body.success !== undefined) {
      if (typeof body.success !== 'boolean') {
        return { error: 'success must be a boolean' };
      }
      if ((body.success && rawOutcome !== 'success') || (!body.success && rawOutcome === 'success')) {
        return { error: 'outcome conflicts with success' };
      }
    }
    return { outcome: rawOutcome };
  }
  if (body.success !== undefined && typeof body.success !== 'boolean') {
    return { error: 'success must be a boolean' };
  }
  return { outcome: body.success ? 'success' : 'fail' };
}

function recordUsedService(
  db: Database.Database,
  table: 'outlook_accounts' | 'icloud_addresses',
  keyCol: 'email' | 'hme',
  keyVal: string,
  svc: string,
): boolean {
  return db.transaction(() => {
    const row = getRow<{ used_services: string }>(db, `SELECT used_services FROM ${table} WHERE ${keyCol} = ?`, keyVal);
    if (!row) return false;
    let used: string[] = [];
    try {
      const parsed = JSON.parse(row.used_services);
      if (Array.isArray(parsed)) used = parsed.filter((v): v is string => typeof v === 'string');
    } catch (error) {
      log.warn(`failed to parse ${table} used_services`, { key: keyVal, error });
    }
    if (!used.includes(svc)) {
      used.push(svc);
      db.prepare(`UPDATE ${table} SET used_services = ? WHERE ${keyCol} = ?`).run(JSON.stringify(used), keyVal);
    }
    return true;
  })();
}

inboxRoutes.post('/inbox/:id/report', async (c) => {
  const id = c.req.param('id');
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const parsedOutcome = parseReportOutcome(body);
  if (parsedOutcome.error || !parsedOutcome.outcome) {
    return c.json({ error: parsedOutcome.error || 'Invalid outcome' }, 400);
  }
  const outcome = parsedOutcome.outcome;
  // Runtime guard: the type annotation is erased, and a non-string `service`
  // from an API client must not reach .trim() / SQL binding.
  const service: string | undefined = typeof body.service === 'string' ? body.service : undefined;

  const db = getDb();
  const row = getInboxRow<{ provider: string; address: string; target_service: string | null }>(c, id, 'provider, address, target_service');
  if (!row) {
    return c.json({ error: 'Inbox not found' }, 404);
  }

  const { provider: providerName, address, target_service: targetService } = row;
  // Trim to the same canonical form dispatch() stores, so fail_log, blocks,
  // used_services and service_stats all key off one name — an auto-block
  // inserted under a padded name would be invisible to the dispatcher lookup.
  const svc = service?.trim() || targetService || undefined;
  if (outcome === 'discard' && !svc) {
    return c.json({ error: 'service is required when discarding an inbox' }, 400);
  }
  const domain = address.split('@')[1];

  const recordPoolService = (): boolean => {
    if (!svc) return false;
    if (providerName === PROVIDER.OUTLOOK) {
      // used_services is keyed on the ACCOUNT email. An alias inbox's address is
      // `local+tag@domain`, which matches no account row — looking it up verbatim
      // would silently no-op and leave the anti-reuse blacklist unwritten.
      const email = accountEmailForInbox(db, c, id, address);
      return recordUsedService(db, 'outlook_accounts', 'email', email, svc);
    }
    if (providerName === PROVIDER.ICLOUD) {
      return recordUsedService(db, 'icloud_addresses', 'hme', address, svc);
    }
    return false;
  };

  if (outcome === 'discard') {
    const excluded = recordPoolService();
    bumpServiceReported(svc!, 'discard');
    logActivity('amber', `Discarded ${address} (${providerName}, ${svc})`);
    return c.json({ ok: true, action: 'discarded', excluded });
  }

  const success = outcome === 'success';
  // Opt-in: only a success (or explicit discard) records the service by default.
  // used_services is a permanent blacklist for that account/service pair, so a
  // transient failure must not burn a paid account unless the operator opts in.
  const shouldRecordService = success || (providerName === PROVIDER.OUTLOOK && getSetting('outlook_record_fail_service') === '1');
  if (shouldRecordService) {
    recordPoolService();
  }

  if (svc) bumpServiceReported(svc, outcome);

  if (success) {
    db.prepare(
      `INSERT INTO provider_stats (provider, success_count, last_success_at)
       VALUES (?, 1, datetime('now'))
       ON CONFLICT(provider) DO UPDATE SET
         success_count = success_count + 1,
         last_success_at = datetime('now')`
    ).run(providerName);

    logActivity('green', `Reported success ${address} (${providerName}${svc ? ', ' + svc : ''})`);
    return c.json({ ok: true, action: 'stats_updated' });
  }

  db.prepare(
    `INSERT INTO provider_stats (provider, fail_count, last_error_at, last_error)
     VALUES (?, 1, datetime('now'), ?)
     ON CONFLICT(provider) DO UPDATE SET
       fail_count = fail_count + 1,
       last_error_at = datetime('now'),
       last_error = ?`
  ).run(providerName, `failed for ${svc}`, `failed for ${svc}`);

  const blocked = checkAutoBlock(db, svc, providerName, domain);
  logActivity('rose', `Reported failure ${address} (${providerName}${svc ? ', ' + svc : ''})${blocked.length ? ' → triggered auto-block' : ''}`);
  return c.json({
    ok: true,
    action: blocked.length ? 'auto_blocked' : 'fail_recorded',
    ...(blocked.length ? { blocked } : {}),
  });
});
