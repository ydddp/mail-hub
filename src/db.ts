import Database from 'better-sqlite3';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, unlinkSync } from 'fs';
import { Worker } from 'node:worker_threads';
import { dirname, join, resolve } from 'path';
import { config } from './config.js';
import { hashApiKey, encryptApiKey } from './crypto.js';
import { createLogger } from './logger.js';
import { errorMessage } from './errors.js';
import { foldAsciiCase } from './mail-address.js';
import { parseTimestamp } from './time.js';

const log = createLogger('db');

let db: Database.Database;
const SQL_TRIM_WHITESPACE = 'char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)';

export const BLOCK_DOMAIN_SQL = `lower(trim(domain, ${SQL_TRIM_WHITESPACE}))`;
export const OUTLOOK_AUTH_EMAIL_SQL = "CASE WHEN json_valid(auth_data) THEN json_extract(auth_data, '$.email') END";
export const OUTLOOK_INBOX_ACCOUNT_SQL = `COALESCE(${OUTLOOK_AUTH_EMAIL_SQL}, address)`;

/** SQLite lower() and this funnel both fold ASCII only. Match JS trim in SQL. */
export function canonicalImapAddress(value: string): string {
  const separator = value.indexOf('@');
  const trimmed = separator < 0 ? value.trim()
    : `${value.slice(0, separator).trim()}@${value.slice(separator + 1).trim()}`;
  return foldAsciiCase(trimmed);
}

function imapAddressSql(column: string): string {
  const whitespace = SQL_TRIM_WHITESPACE;
  const separator = `instr(${column}, '@')`;
  return `lower(CASE WHEN ${separator} = 0 THEN trim(${column}, ${whitespace})
    ELSE trim(substr(${column}, 1, ${separator} - 1), ${whitespace}) || '@'
      || trim(substr(${column}, ${separator} + 1), ${whitespace}) END)`;
}

export const IMAP_ADDRESS_KEY_SQL = imapAddressSql('address');

export interface ImapLeaseWindow {
  created_at: string;
  closed_at: string | null;
  expires_at: string | null;
}

/** Missing bounds cannot prove separation; equal endpoints allow adjacent reuse. */
function imapLeaseBounds(lease: ImapLeaseWindow) {
  const created = parseTimestamp(lease.created_at);
  const ends = [parseTimestamp(lease.closed_at), parseTimestamp(lease.expires_at)].filter(Number.isFinite);
  return { start: Number.isFinite(created) ? created : -Infinity, end: ends.length ? Math.min(...ends) : Infinity };
}

export function imapLeasesOverlap(a: ImapLeaseWindow, b: ImapLeaseWindow): boolean {
  const first = imapLeaseBounds(a);
  const second = imapLeaseBounds(b);
  return Math.max(first.start, second.start) < Math.min(first.end, second.end);
}

export function overlappingImapLeaseIds(leases: (ImapLeaseWindow & { id: string })[]): Set<string> {
  const ids = new Set<string>();
  if (leases.length < 2) return ids;
  const windows = leases.map(lease => ({ id: lease.id, ...imapLeaseBounds(lease) }))
    .filter(w => w.start < w.end).sort((a, b) => a.start - b.start);
  // Only the furthest end can extend the current group. Any other open
  // window has already been marked when it overlapped that leader.
  let furthest = windows[0];
  for (let i = 1; i < windows.length; i++) {
    const current = windows[i];
    if (current.start < furthest.end) {
      ids.add(furthest.id);
      ids.add(current.id);
    }
    if (current.end > furthest.end) furthest = current;
  }
  return ids;
}

function guardImapAddresses(database: Database.Database): void {
  // Triggers preserve pre-existing duplicates while guarding every subsequent
  // writer atomically. A unique index would prevent startup on legacy data.
  database.exec(`
    CREATE TABLE IF NOT EXISTS imap_ambiguous_leases (inbox_id TEXT PRIMARY KEY);
    CREATE INDEX IF NOT EXISTS idx_inboxes_imap_lease_address
      ON inboxes(${IMAP_ADDRESS_KEY_SQL}) WHERE provider = 'imap';
    CREATE INDEX IF NOT EXISTS idx_inboxes_imap_active_address
      ON inboxes(${IMAP_ADDRESS_KEY_SQL}) WHERE provider = 'imap' AND status = 'active';
    CREATE TRIGGER IF NOT EXISTS imap_active_address_insert
    BEFORE INSERT ON inboxes WHEN NEW.provider = 'imap' AND NEW.status = 'active'
    BEGIN
      SELECT RAISE(ABORT, 'IMAP active address conflict') WHERE EXISTS (
        SELECT 1 FROM inboxes WHERE provider = 'imap' AND status = 'active'
          AND ${IMAP_ADDRESS_KEY_SQL} = ${imapAddressSql('NEW.address')}
      );
    END;
    CREATE TRIGGER IF NOT EXISTS imap_active_address_update
    BEFORE UPDATE OF address, provider, status ON inboxes
    WHEN NEW.provider = 'imap' AND NEW.status = 'active'
    BEGIN
      SELECT RAISE(ABORT, 'IMAP active address conflict') WHERE EXISTS (
        SELECT 1 FROM inboxes WHERE provider = 'imap' AND status = 'active' AND id != OLD.id
          AND ${IMAP_ADDRESS_KEY_SQL} = ${imapAddressSql('NEW.address')}
      );
    END;
  `);

  const duplicates = allRows<{ address: string; count: number; inbox_ids: string }>(database, `
    SELECT ${IMAP_ADDRESS_KEY_SQL} AS address, COUNT(*) AS count, json_group_array(id) AS inbox_ids
    FROM (SELECT id, address FROM inboxes WHERE provider = 'imap' AND status = 'active' ORDER BY id)
    GROUP BY ${IMAP_ADDRESS_KEY_SQL} HAVING COUNT(*) > 1 ORDER BY address
  `);
  if (duplicates.length > 0) {
    const groups = duplicates.map(({ address, count, inbox_ids }) => ({ address, count, inboxIds: JSON.parse(inbox_ids) as string[] }));
    const quarantine = database.prepare('INSERT OR IGNORE INTO imap_ambiguous_leases (inbox_id) VALUES (?)');
    database.transaction(() => {
      for (const group of groups) {
        const leases = allRows<ImapLeaseWindow & { id: string }>(database,
          `SELECT id, created_at, closed_at, expires_at FROM inboxes WHERE provider = 'imap' AND status = 'active' AND ${IMAP_ADDRESS_KEY_SQL} = ?`, group.address);
        for (const id of overlappingImapLeaseIds(leases)) quarantine.run(id);
      }
    })();
    log.warn('ambiguous active IMAP addresses', {
      groupCount: groups.length,
      inboxCount: groups.reduce((count, group) => count + group.count, 0),
      groups,
    });
  }
}

export const DEFAULT_SETTINGS = {
  backup_enabled: '1',
  backup_interval_hours: '6',
  backup_max_count: '5',
  retention_activity_days: '30',
  retention_faillog_days: '7',
  retention_inbox_days: '7',
  // 0 disables metadata history; 90/365 retain it for the selected period;
  // -1 means permanent. No message content or credentials are ever archived.
  retention_history_days: '0',
  retention_inbound_days: '2',
  proxy_url: '',
  batch_concurrency: '5',
  icloud_pool_enabled: '1',
  icloud_pool_target: '10',
  icloud_pool_interval_minutes: '15',
} as const;

export type BackupInfo = {
  filename: string;
  size: number;
  createdAt: string;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS batch_jobs (
  id TEXT PRIMARY KEY,
  pool TEXT NOT NULL,
  kind TEXT NOT NULL,
  scope_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  total INTEGER NOT NULL,
  completed INTEGER NOT NULL DEFAULT 0,
  summary_json TEXT NOT NULL DEFAULT '{}',
  error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS batch_jobs_running_pool ON batch_jobs(pool) WHERE status = 'running';
CREATE TABLE IF NOT EXISTS batch_job_unknowns (
  job_id TEXT NOT NULL REFERENCES batch_jobs(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('check', 'renew', 'verify')),
  PRIMARY KEY (job_id, email)
);

-- Asset recovery rows are permanent; inbox retention must never cascade here.
CREATE TABLE IF NOT EXISTS creation_recoveries (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  phase TEXT NOT NULL CHECK (phase IN ('attempting','upstream_created','auth_pending','ready','claimed','outcome_unknown')),
  config_snapshot TEXT NOT NULL,
  config_fingerprint TEXT NOT NULL,
  api_base TEXT NOT NULL,
  variables_json TEXT NOT NULL,
  address TEXT NOT NULL,
  auth_data TEXT NOT NULL,
  response_history_json TEXT NOT NULL DEFAULT '[]',
  credential_checkpoint_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT,
  upstream_created_at TEXT,
  requested_inbox_id TEXT,
  claimed_inbox_id TEXT,
  claimed_at TEXT,
  last_status INTEGER,
  operation_id TEXT,
  operation_lease_until TEXT
);
CREATE INDEX IF NOT EXISTS creation_recoveries_phase ON creation_recoveries(phase, created_at);
CREATE TRIGGER IF NOT EXISTS creation_recovery_immutable_snapshot
BEFORE UPDATE OF provider, config_snapshot, config_fingerprint, api_base, variables_json, created_at, expires_at, requested_inbox_id ON creation_recoveries
BEGIN SELECT RAISE(ABORT, 'Creation recovery snapshot is immutable'); END;
CREATE TRIGGER IF NOT EXISTS creation_recovery_permanent_claim
BEFORE UPDATE OF claimed_inbox_id ON creation_recoveries
WHEN OLD.claimed_inbox_id IS NOT NULL AND NEW.claimed_inbox_id IS NOT OLD.claimed_inbox_id
BEGIN SELECT RAISE(ABORT, 'Creation recovery was already claimed'); END;

CREATE TABLE IF NOT EXISTS inboxes (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  address TEXT NOT NULL,
  auth_data TEXT NOT NULL,
  api_base TEXT,
  target_service TEXT,
  owner_key TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT,
  closed_at TEXT,
  status TEXT NOT NULL DEFAULT 'active'
);

-- Safe metadata retained after an inbox row is purged. This table deliberately
-- has no auth_data, api_base, message content, or owner key: it is an audit
-- index, not a way to resurrect or read a deleted mailbox.
CREATE TABLE IF NOT EXISTS inbox_history (
  inbox_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  address TEXT NOT NULL,
  target_service TEXT,
  created_at TEXT,
  closed_at TEXT,
  expires_at TEXT,
  archived_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS inbox_history_archived_at
  ON inbox_history(archived_at DESC, inbox_id DESC);
CREATE INDEX IF NOT EXISTS inbox_history_address
  ON inbox_history(address COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS inbox_history_service
  ON inbox_history(target_service COLLATE NOCASE);

-- Mail received through Cloudflare Email Routing. The envelope recipient is
-- the ownership boundary; the raw MIME is parsed at ingestion and not kept.
CREATE TABLE IF NOT EXISTS worker_ingest_key (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  digest TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS inbound_messages (
  id TEXT PRIMARY KEY,
  source_message_id TEXT,
  recipient TEXT NOT NULL,
  from_address TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL DEFAULT '',
  excerpt TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL DEFAULT '',
  html TEXT NOT NULL DEFAULT '',
  received_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS inbound_messages_source_recipient
  ON inbound_messages(recipient, source_message_id)
  WHERE source_message_id IS NOT NULL AND source_message_id != '';
CREATE INDEX IF NOT EXISTS inbound_messages_recipient_arrival
  ON inbound_messages(recipient, created_at DESC);
CREATE INDEX IF NOT EXISTS inbound_messages_domain_arrival
  ON inbound_messages(substr(recipient, instr(recipient, '@') + 1), created_at DESC);

CREATE TABLE IF NOT EXISTS blocks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  service TEXT NOT NULL,
  domain TEXT NOT NULL,
  provider TEXT,
  blocked_at TEXT NOT NULL DEFAULT (datetime('now')),
  reason TEXT,
  UNIQUE(service, domain)
);

CREATE TABLE IF NOT EXISTS provider_stats (
  provider TEXT PRIMARY KEY,
  last_success_at TEXT,
  last_error_at TEXT,
  last_error TEXT,
  success_count INTEGER DEFAULT 0,
  fail_count INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS provider_config (
  provider TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 1,
  priority INTEGER NOT NULL DEFAULT 0,
  config_json TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS dispatch_rules (
  service TEXT PRIMARY KEY,
  order_json TEXT NOT NULL,
  others TEXT NOT NULL DEFAULT 'append',
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS outlook_accounts (
  email TEXT PRIMARY KEY,
  password TEXT NOT NULL,
  client_id TEXT NOT NULL DEFAULT '',
  refresh_token TEXT NOT NULL DEFAULT '',
  token_status TEXT DEFAULT '',
  token_renewed_at TEXT,
  assigned_inbox_id TEXT,
  assigned_at TEXT,
  group_name TEXT DEFAULT '未分组',
  account_type TEXT NOT NULL DEFAULT 'short',
  last_checked_at TEXT,
  oauth_last_session_id TEXT,
  oauth_last_error TEXT,
  used_services TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Private append-only token response assets; deliberately no cascading FK.
CREATE TABLE IF NOT EXISTS outlook_credential_checkpoints (
  id TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL,
  email TEXT,
  issuing_client_id TEXT NOT NULL,
  origin_refresh_fingerprint TEXT NOT NULL,
  origin_oauth_session_id TEXT,
  source TEXT NOT NULL,
  http_status INTEGER,
  received_at TEXT NOT NULL,
  credentials_json TEXT NOT NULL,
  raw_response TEXT
);

CREATE TABLE IF NOT EXISTS outlook_oauth_sessions (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  scopes TEXT NOT NULL,
  tenant TEXT NOT NULL,
  preset TEXT NOT NULL DEFAULT 'custom',
  state_hash TEXT NOT NULL UNIQUE,
  code_verifier TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  automation_status TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  claimed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS yyds_accounts (
  api_key TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  status TEXT DEFAULT 'active',
  supports_wildcard INTEGER,
  inbox_count INTEGER DEFAULT 0,
  last_used_at TEXT,
  daily_calls INTEGER DEFAULT 0,
  daily_reset_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS yyds_domain_cache (
  domain TEXT PRIMARY KEY,
  cached_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS api_keys (
  key TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  call_count INTEGER DEFAULT 0,
  last_used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS block_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  service TEXT NOT NULL DEFAULT '*',
  provider TEXT NOT NULL DEFAULT '*',
  threshold INTEGER NOT NULL DEFAULT 3,
  window_hours INTEGER NOT NULL DEFAULT 24,
  scope TEXT NOT NULL DEFAULT 'per_service',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS fail_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  service TEXT NOT NULL,
  provider TEXT NOT NULL,
  domain TEXT NOT NULL,
  reported_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS service_stats (
  name TEXT PRIMARY KEY,
  inbox_count INTEGER NOT NULL DEFAULT 0,
  success_count INTEGER NOT NULL DEFAULT 0,
  fail_count INTEGER NOT NULL DEFAULT 0,
  discard_count INTEGER NOT NULL DEFAULT 0,
  first_used_at TEXT,
  last_used_at TEXT
);

CREATE TABLE IF NOT EXISTS activity_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL DEFAULT 'blue',
  text TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS template_providers (
  name TEXT PRIMARY KEY,
  config_json TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS smtp_domains (
  domain TEXT PRIMARY KEY,
  mx TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  pending INTEGER NOT NULL DEFAULT 0,
  managed_record TEXT,
  excluded TEXT NOT NULL DEFAULT '[]',
  probe TEXT,
  probe_until TEXT,
  verified_at TEXT
);
CREATE TABLE IF NOT EXISTS smtp_labels (
  domain TEXT NOT NULL, label TEXT NOT NULL, uses INTEGER NOT NULL,
  PRIMARY KEY(domain, label)
);
CREATE TABLE IF NOT EXISTS smtp_words (
  word TEXT PRIMARY KEY, enabled INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS smtp_gateway (
  id INTEGER PRIMARY KEY CHECK (id = 1), mx TEXT NOT NULL, seen_at TEXT NOT NULL,
  received_day TEXT, received INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS imap_accounts (
  id TEXT PRIMARY KEY,
  host TEXT NOT NULL,
  port INTEGER NOT NULL DEFAULT 993,
  user TEXT NOT NULL,
  password TEXT NOT NULL,
  domain TEXT NOT NULL,
  tls INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active',
  last_checked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS icloud_accounts (
  id TEXT PRIMARY KEY,
  apple_id TEXT NOT NULL,
  region TEXT NOT NULL DEFAULT 'global',
  auth_mode TEXT NOT NULL DEFAULT 'cookie',
  cookies TEXT NOT NULL DEFAULT '',
  password TEXT NOT NULL DEFAULT '',
  trust_token TEXT NOT NULL DEFAULT '',
  hme_service_url TEXT NOT NULL DEFAULT '',
  pool_cooldown_until TEXT,
  imap_host TEXT NOT NULL DEFAULT 'imap.mail.me.com',
  imap_port INTEGER NOT NULL DEFAULT 993,
  imap_user TEXT NOT NULL DEFAULT '',
  imap_password TEXT NOT NULL DEFAULT '',
  imap_tls INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active',
  last_error TEXT,
  last_checked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS icloud_addresses (
  hme TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  anonymous_id TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL DEFAULT 'free',
  assigned_inbox_id TEXT,
  assigned_at TEXT,
  use_count INTEGER NOT NULL DEFAULT 0,
  used_services TEXT NOT NULL DEFAULT '[]',
  upstream_active INTEGER,
  upstream_checked_at TEXT,
  retire_op_id TEXT,
  retire_started_at INTEGER,
  retire_lease_until INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_icloud_addresses_free
  ON icloud_addresses (account_id, state);

CREATE TABLE IF NOT EXISTS icloud_auth_sessions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending_mfa',
  error TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`;

export function initDb(): Database.Database {
  const dir = dirname(config.dbPath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

  db = new Database(config.dbPath);
  db.pragma('journal_mode = WAL');
  // Created accounts and issued tokens are permanent assets that cannot be
  // re-imported or safely reissued after a lost commit. FULL syncs the WAL on
  // every commit, including private recovery/checkpoint writes. Durability
  // still depends on the underlying storage honoring synchronization calls.
  db.pragma('synchronous = FULL');

  db.exec(SCHEMA);
  // A create may have committed just before the process stopped. Do not replay
  // the write or assume it failed merely because its response was not saved.
  db.prepare(`UPDATE creation_recoveries SET phase = 'outcome_unknown', updated_at = ? WHERE phase = 'attempting'`)
    .run(new Date().toISOString());
  // A process restart cannot safely replay an in-flight refresh-token rotation.
  db.prepare(`UPDATE batch_jobs SET status = 'interrupted', error = 'Server restarted; unfinished accounts were not retried', updated_at = ? WHERE status = 'running'`)
    .run(new Date().toISOString());

  const migrations = [
    `ALTER TABLE imap_accounts ADD COLUMN delivery TEXT NOT NULL DEFAULT 'auto' CHECK (delivery IN ('auto','imap','worker'))`,
    `ALTER TABLE outlook_accounts ADD COLUMN account_type TEXT NOT NULL DEFAULT 'short'`,
    `ALTER TABLE outlook_accounts ADD COLUMN last_checked_at TEXT`,
    `ALTER TABLE outlook_accounts ADD COLUMN used_services TEXT NOT NULL DEFAULT '[]'`,
    `ALTER TABLE block_rules ADD COLUMN scope TEXT NOT NULL DEFAULT 'per_service'`,
    `ALTER TABLE yyds_accounts ADD COLUMN daily_calls INTEGER DEFAULT 0`,
    `ALTER TABLE yyds_accounts ADD COLUMN daily_reset_at TEXT`,
    `ALTER TABLE provider_config ADD COLUMN auto_dispatch INTEGER NOT NULL DEFAULT 1`,
    `ALTER TABLE inboxes ADD COLUMN owner_key TEXT`,
    `ALTER TABLE block_rules ADD COLUMN domain_level INTEGER NOT NULL DEFAULT 2`,
    `ALTER TABLE api_keys ADD COLUMN key_encrypted TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE api_keys ADD COLUMN daily_limit INTEGER`,
    `ALTER TABLE api_keys ADD COLUMN daily_calls INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE api_keys ADD COLUMN daily_reset_at TEXT`,
    `ALTER TABLE outlook_accounts ADD COLUMN api_type TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE outlook_accounts ADD COLUMN oauth_last_session_id TEXT`,
    `ALTER TABLE outlook_accounts ADD COLUMN oauth_last_error TEXT`,
    `ALTER TABLE outlook_oauth_sessions ADD COLUMN preset TEXT NOT NULL DEFAULT 'custom'`,
    // When a lease actually ended. expires_at is only ever the PLANNED end, so
    // an early manual close leaves it in the future; the mailbox view needs the
    // real boundary to tell "arrived during this lease" from "arrived after it
    // was released". NULL on rows closed before this column existed, which
    // callers must read as "end unknown", not "still open".
    `ALTER TABLE inboxes ADD COLUMN closed_at TEXT`,
    // When the account was claimed for its current inbox. The orphan reaper
    // needs it to spare a just-claimed account whose inbox row is milliseconds
    // from being written; icloud_addresses has carried the same column from
    // birth for the same reason.
    `ALTER TABLE outlook_accounts ADD COLUMN assigned_at TEXT`,
    // An authorization code may issue credentials just as its account/session
    // is superseded. Retain those paid credentials separately from the guarded
    // account commit; this sensitive checkpoint is never part of public status.
    `ALTER TABLE outlook_oauth_sessions ADD COLUMN credential_checkpoint TEXT`,
    // Old rows are unknown until a complete successful Apple LIST verifies them.
    `ALTER TABLE icloud_addresses ADD COLUMN upstream_active INTEGER`,
    `ALTER TABLE icloud_addresses ADD COLUMN upstream_checked_at TEXT`,
    // Milliseconds from Date.now(), shared by acquisition and all lease fences.
    // NULL legacy operations are recovered only after a complete Apple LIST.
    `ALTER TABLE icloud_addresses ADD COLUMN retire_op_id TEXT`,
    `ALTER TABLE icloud_addresses ADD COLUMN retire_started_at INTEGER`,
    `ALTER TABLE icloud_addresses ADD COLUMN retire_lease_until INTEGER`,
    `ALTER TABLE batch_jobs ADD COLUMN retry_of TEXT`,
    `ALTER TABLE service_stats ADD COLUMN discard_count INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE icloud_addresses ADD COLUMN used_services TEXT NOT NULL DEFAULT '[]'`,
  ];
  for (const sql of migrations) {
    try { db.exec(sql); } catch (e) {
      const message = errorMessage(e);
      if (!message.includes('duplicate column')) log.warn('migration failed', { error: e });
    }
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS batch_jobs_retry_of ON batch_jobs(retry_of) WHERE retry_of IS NOT NULL');

  guardImapAddresses(db);

  removeNullProviderConfigRows(db);

  db.exec(`
    -- Reverse traversal also orders the implicit rowid DESC on same-second ties.
    CREATE INDEX IF NOT EXISTS idx_inboxes_created ON inboxes(created_at);
    CREATE INDEX IF NOT EXISTS idx_inboxes_status_created ON inboxes(status, created_at);
    CREATE INDEX IF NOT EXISTS idx_inboxes_provider_address ON inboxes(provider, address);
    CREATE INDEX IF NOT EXISTS idx_inboxes_owner ON inboxes(owner_key);
    CREATE INDEX IF NOT EXISTS idx_inboxes_service ON inboxes(target_service);
    CREATE INDEX IF NOT EXISTS idx_inboxes_expires ON inboxes(expires_at);
    CREATE INDEX IF NOT EXISTS idx_fail_log_reported ON fail_log(reported_at);
    CREATE INDEX IF NOT EXISTS idx_fail_log_service ON fail_log(service, domain);
    CREATE INDEX IF NOT EXISTS idx_activity_log_created ON activity_log(created_at);
    CREATE INDEX IF NOT EXISTS idx_outlook_assigned ON outlook_accounts(assigned_inbox_id);
    CREATE INDEX IF NOT EXISTS idx_outlook_status ON outlook_accounts(token_status);
    CREATE INDEX IF NOT EXISTS idx_outlook_oauth_email ON outlook_oauth_sessions(email);
    CREATE INDEX IF NOT EXISTS idx_outlook_oauth_state ON outlook_oauth_sessions(state_hash);
    CREATE INDEX IF NOT EXISTS idx_outlook_oauth_status ON outlook_oauth_sessions(status);
    CREATE INDEX IF NOT EXISTS idx_inboxes_outlook_account_created
      ON inboxes(${OUTLOOK_INBOX_ACCOUNT_SQL}, created_at DESC)
      WHERE provider = 'outlook';
  `);

  seedServiceStats(db);

  if (config.apiSecret) {
    // Older admin creates wrote the bearer itself. Never reassign a matching
    // user hash, and do not guess which other values might be old secrets.
    db.prepare(`UPDATE inboxes SET owner_key = NULL WHERE owner_key = ?
      AND NOT EXISTS (SELECT 1 FROM api_keys WHERE key = inboxes.owner_key)`).run(config.apiSecret);
    const unmigrated = allRows<{ key: string }>(db, `SELECT key FROM api_keys WHERE key LIKE 'mk_%'`);
    if (unmigrated.length > 0) {
      const updateKey = db.prepare(`UPDATE api_keys SET key = ?, key_encrypted = ? WHERE key = ?`);
      const updateOwner = db.prepare(`UPDATE inboxes SET owner_key = ? WHERE owner_key = ?`);
      db.transaction(() => {
        for (const { key: plainKey } of unmigrated) {
          const hashed = hashApiKey(plainKey);
          const encrypted = encryptApiKey(plainKey, config.apiSecret);
          updateKey.run(hashed, encrypted, plainKey);
          updateOwner.run(hashed, plainKey);
        }
      })();
      log.info('migrated API keys to hash storage', { count: unmigrated.length });
    }
  }

  return db;
}

export function getDb(): Database.Database {
  if (!db) throw new Error('Database not initialized. Call initDb() first.');
  return db;
}

// Seed durable service stats from whatever history is still retained. Runs
// every boot but ON CONFLICT DO NOTHING makes it a no-op for services that
// already have a row — live bumps (bumpServiceCreated/bumpServiceReported)
// own the counters from then on, so purging old inboxes/fail_log rows no
// longer erases a service from the stats.
export function seedServiceStats(database: Database.Database): void {
  database.exec(`
    INSERT INTO service_stats (name, inbox_count, fail_count, first_used_at, last_used_at)
    SELECT i.target_service, COUNT(*),
      (SELECT COUNT(*) FROM fail_log f WHERE f.service = i.target_service),
      MIN(i.created_at), MAX(i.created_at)
    FROM inboxes i
    WHERE i.target_service IS NOT NULL AND i.target_service != ''
    GROUP BY i.target_service
    ON CONFLICT(name) DO NOTHING;

    INSERT INTO service_stats (name, fail_count, first_used_at, last_used_at)
    SELECT f.service, COUNT(*), MIN(f.reported_at), MAX(f.reported_at)
    FROM fail_log f
    WHERE f.service != ''
    GROUP BY f.service
    ON CONFLICT(name) DO NOTHING;
  `);
}

const STATEMENT_CACHE_LIMIT = 512;
const statementCache = new WeakMap<Database.Database, Map<string, Database.Statement>>();

export function prepareCached(database: Database.Database, sql: string): Database.Statement {
  let cache = statementCache.get(database);
  if (!cache) {
    cache = new Map();
    statementCache.set(database, cache);
  }
  let stmt = cache.get(sql);
  if (!stmt) {
    if (cache.size >= STATEMENT_CACHE_LIMIT) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    stmt = database.prepare(sql);
    cache.set(sql, stmt);
  }
  return stmt;
}

export function getRow<T>(database: Database.Database, sql: string, ...params: unknown[]): T | undefined {
  return prepareCached(database, sql).get(...params) as T | undefined;
}

export function allRows<T>(database: Database.Database, sql: string, ...params: unknown[]): T[] {
  return prepareCached(database, sql).all(...params) as T[];
}

export function getSetting(key: string, defaultValue = ''): string {
  const row = getRow<{ value: string }>(getDb(), `SELECT value FROM settings WHERE key = ?`, key);
  return row?.value ?? defaultValue;
}

export function insertDomainBlock(
  database: Database.Database, service: string, domain: string, provider: string | null, reason: string | null,
): boolean {
  return prepareCached(database, `
    INSERT OR IGNORE INTO blocks (service, domain, provider, reason)
    SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM blocks WHERE service = ? AND ${BLOCK_DOMAIN_SQL} = ?)
  `).run(service, domain, provider, reason, service, domain).changes === 1;
}

export function buildSetClause(body: Record<string, unknown>, fieldMap: Record<string, (v: unknown) => unknown>): { setClause: string; params: unknown[] } | null {
  const clauses: string[] = [];
  const params: unknown[] = [];
  for (const [field, mapper] of Object.entries(fieldMap)) {
    if (body[field] !== undefined) {
      clauses.push(`${field} = ?`);
      params.push(mapper(body[field]));
    }
  }
  if (clauses.length === 0) return null;
  return { setClause: clauses.join(', '), params };
}

export function setSetting(key: string, value: string): void {
  prepareCached(getDb(), `
    INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
  `).run(key, value);
}

export function bumpServiceCreated(name: string): void {
  const service = typeof name === 'string' ? name.trim() : '';
  if (!service) return;
  prepareCached(getDb(), `
    INSERT INTO service_stats (name, inbox_count, first_used_at, last_used_at)
    VALUES (?, 1, datetime('now'), datetime('now'))
    ON CONFLICT(name) DO UPDATE SET
      inbox_count = inbox_count + 1,
      last_used_at = datetime('now')
  `).run(service);
}

export type ReportOutcome = 'success' | 'fail' | 'discard';

export function bumpServiceReported(name: string, outcome: ReportOutcome | boolean): void {
  const service = typeof name === 'string' ? name.trim() : '';
  if (!service) return;
  const resolved: ReportOutcome = outcome === true ? 'success' : outcome === false ? 'fail' : outcome;
  // Column picked from an allowlisted enum, never from user input.
  const column = resolved === 'success'
    ? 'success_count'
    : resolved === 'discard'
      ? 'discard_count'
      : 'fail_count';
  prepareCached(getDb(), `
    INSERT INTO service_stats (name, ${column}, first_used_at, last_used_at)
    VALUES (?, 1, datetime('now'), datetime('now'))
    ON CONFLICT(name) DO UPDATE SET ${column} = ${column} + 1
  `).run(service);
}

// `provider TEXT PRIMARY KEY` is not NOT NULL in SQLite, so a registration
// with an undefined name once inserted thousands of NULL-keyed rows (the
// WHERE provider = ? existence check never matches NULL). The registry now
// rejects such names; this removes what earlier builds left behind.
export function removeNullProviderConfigRows(database: Database.Database): number {
  return database.prepare(`DELETE FROM provider_config WHERE provider IS NULL`).run().changes;
}

const BACKUP_NAME = /^mail-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z(?:-\d+)?\.db$/;

function backupDir(): string {
  const dir = resolve(dirname(config.dbPath), 'backups');
  const st = lstatSync(dir, { throwIfNoEntry: false });
  if (st && !st.isDirectory()) throw new Error('Invalid backup directory');
  return dir;
}

function backupInfo(dir: string, filename: string): BackupInfo | undefined {
  if (!BACKUP_NAME.test(filename)) return;
  const st = lstatSync(join(dir, filename), { throwIfNoEntry: false });
  if (!st?.isFile() || st.nlink !== 1) return;
  return { filename, size: st.size, createdAt: st.mtime.toISOString() };
}

// SQLite can create WAL/SHM even on read-only open. Keep those files inside
// an operation-owned directory, never alongside an operator's snapshot.
async function withStaging<T>(dir: string, run: (path: string) => Promise<T>): Promise<T> {
  const scratch = mkdtempSync(join(dir, '.snapshot-'));
  try { return await run(join(scratch, 'snapshot.db')); }
  finally { rmSync(scratch, { recursive: true, force: true }); }
}

let backupInFlight: Promise<BackupInfo> | undefined;

export async function backupDb(): Promise<BackupInfo> {
  if (backupInFlight) return backupInFlight;
  const dir = backupDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  backupInFlight = withStaging(dir, async temp => {
    await getDb().backup(temp);
    await verifyBackupFile(temp);
    chmodSync(temp, 0o600);
    const base = 'mail-' + new Date().toISOString().replace(/[:.]/g, '-');
    for (let i = 0; ; i++) {
      const filename = `${base}${i ? `-${i}` : ''}.db`;
      const dest = join(dir, filename);
      if (['-wal', '-shm', '-journal'].some(s => lstatSync(dest + s, { throwIfNoEntry: false }))) continue;
      // Atomic no-replace publication, including a second process racing us.
      try { linkSync(temp, dest); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw error;
      }
      unlinkSync(temp);
      const result = backupInfo(dir, filename);
      if (!result) throw new Error('Backup publication failed');
      pruneBackups(filename);
      return result;
    }
  });
  try { return await backupInFlight; } finally { backupInFlight = undefined; }
}

export type BackupVerification = {
  filename: string;
  size: number;
  integrityCheck: string;
  tables: string[];
  requiredTables: string[];
  ok: true;
};

const BACKUP_SCHEMA = {
  inboxes: ['id', 'provider', 'address', 'auth_data', 'status', 'created_at', 'target_service', 'owner_key', 'expires_at'],
  settings: ['key', 'value'], service_stats: ['name', 'inbox_count', 'success_count', 'fail_count'],
  api_keys: ['key', 'name', 'active'],
};

async function verifyBackupFile(path: string, source?: { path: string; dev: bigint; ino: bigint; size: bigint }): Promise<string[]> {
  const worker = new Worker(new URL('./backup-worker.cjs', import.meta.url), {
    workerData: { path, source, schema: BACKUP_SCHEMA }, execArgv: [],
  });
  return new Promise<string[]>((resolve, reject) => {
    let tables: string[] | undefined;
    worker.once('message', result => { tables = result.tables; });
    worker.once('error', () => { tables = undefined; });
    worker.once('exit', code => {
      if (code === 0 && tables) resolve(tables);
      else reject(new Error('Backup verification failed'));
    });
  });
}

export class VerificationBusy extends Error {}
let verifying = false;

export async function verifyBackup(filename: string): Promise<BackupVerification> {
  const dir = backupDir();
  const info = backupInfo(dir, filename);
  if (!info) throw new Error('Backup verification unavailable');
  if (verifying) throw new VerificationBusy();
  const path = join(dir, filename);
  const { dev, ino, size } = lstatSync(path, { bigint: true });
  verifying = true;
  try {
    const tables = await withStaging(dir, temp => verifyBackupFile(temp, { path, dev, ino, size }));
    return { filename, size: info.size, integrityCheck: 'ok', tables, requiredTables: Object.keys(BACKUP_SCHEMA), ok: true };
  } finally { verifying = false; }
}

export function listBackups(): BackupInfo[] {
  const dir = backupDir();
  if (!existsSync(dir)) return [];
  return readdirSync(dir).map(filename => backupInfo(dir, filename))
    .filter((entry): entry is BackupInfo => !!entry)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.filename.localeCompare(a.filename));
}

export function deleteBackup(filename: string): void {
  const dir = backupDir();
  if (!backupInfo(dir, filename)) throw new Error('Invalid backup file');
  unlinkSync(join(dir, filename));
}

function pruneBackups(published: string): void {
  const maxCount = Math.max(1, parseInt(getSetting('backup_max_count', DEFAULT_SETTINGS.backup_max_count), 10) || 5);
  const older = listBackups().filter(entry => entry.filename !== published);
  for (const backup of older.slice(maxCount - 1)) {
    try {
      deleteBackup(backup.filename);
    } catch (e) {
      log.warn('failed to prune backup', { filename: backup.filename, error: e });
    }
  }
}

export function logActivity(type: string, text: string): void {
  prepareCached(db, `INSERT INTO activity_log (type, text) VALUES (?, ?)`).run(type, text);
}
