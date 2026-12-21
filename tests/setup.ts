import { afterAll, beforeAll, beforeEach } from 'vitest';
import { createTestDatabasePath, assertTestPath } from './helpers/test-storage.js';
import type Database from 'better-sqlite3';

process.env.API_SECRET = 'admin-secret';
process.env.INBOUND_MAIL_SECRET = 'inbound-secret';
// Setup runs before the suite's static imports. Each suite gets a new file,
// so a cached SQLite handle can never refer to a file another suite unlinks.
process.env.DB_PATH = createTestDatabasePath();

let initDb: () => Database.Database;
let getDb: () => Database.Database;
let registerAllProviders: () => void;
let registry: { clear(): void };
let rateLimiter: { reset(): void };
let resetTokenCache: () => void;
let resetRenewalAttempts: () => void;

const TABLES = [
  'batch_job_unknowns',
  'batch_jobs',
  'creation_recoveries',
  'imap_ambiguous_leases',
  'inboxes',
  'inbox_history',
  'inbound_messages',
  'worker_ingest_key',
  'blocks',
  'provider_stats',
  'provider_config',
  'dispatch_rules',
  'outlook_accounts',
  'outlook_oauth_sessions',
  'outlook_credential_checkpoints',
  'yyds_accounts',
  'yyds_domain_cache',
  'smtp_domains',
  'smtp_labels',
  'smtp_words',
  'smtp_gateway',
  'imap_accounts',
  'icloud_accounts',
  'icloud_addresses',
  'icloud_auth_sessions',
  'settings',
  'api_keys',
  'fail_log',
  'service_stats',
  'block_rules',
  'activity_log',
  'template_providers',
] as const;

let cachedDb: Database.Database | null = null;
let deleteStmts: Database.Statement[] = [];
let totalChangesStmt: Database.Statement | null = null;
let baselineChanges = -1;

beforeAll(async () => {
  ({ initDb, getDb } = await import('../src/db.js'));
  ({ registerAllProviders, registry } = await import('../src/providers/index.js'));
  ({ rateLimiter } = await import('../src/rate-limiter.js'));
  ({ resetTokenCache } = await import('../src/providers/outlook.js'));
  ({ resetRenewalAttempts } = await import('../src/providers/icloud-pool.js'));

  assertTestPath(process.env.DB_PATH!);
  initDb();
});

beforeEach(() => {
  const db = getDb();
  if (db !== cachedDb || !totalChangesStmt) {
    cachedDb = db;
    deleteStmts = TABLES.map((table) => db.prepare(`DELETE FROM ${table}`));
    totalChangesStmt = db.prepare('SELECT total_changes() AS n');
    baselineChanges = -1;
  }
  // Provider instances can cache remote reads without writing to SQLite.
  registry.clear();
  const totalChanges = totalChangesStmt;
  db.transaction(() => {
    if ((totalChanges.get() as { n: number }).n !== baselineChanges) {
      for (const stmt of deleteStmts) stmt.run();
    }
    registerAllProviders();
  })();
  baselineChanges = (totalChanges.get() as { n: number }).n;
  rateLimiter.reset();
  resetTokenCache();
  resetRenewalAttempts();
});

afterAll(() => {
  getDb().close();
  // The reporter cleans up only a wholly successful run. A failing test or
  // hook keeps the DB, WAL, backups and auth files together for inspection.
});
