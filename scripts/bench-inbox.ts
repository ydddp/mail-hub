// Run with: node --import tsx scripts/bench-inbox.ts
// Exercise the real Hono routes without a listener, network providers or persistent data.
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { initDb } from '../src/db.js';
import { registerAllProviders } from '../src/providers/index.js';

config.dbPath = ':memory:';
config.apiSecret = '';
config.inboundMailLocalOnly = true;
const db = initDb();
registerAllProviders();
const app = createApp();

type InboxPage = { total: number; inboxes: { id: string }[] };

async function measure<T>(path: string, verify: (body: T) => void) {
  const samples: number[] = [];
  for (let i = 0; i < 13; i++) {
    const start = performance.now();
    const res = await app.request(`/api/${path}`);
    const body = await res.json() as T;
    const elapsed = performance.now() - start;
    assert.equal(res.status, 200);
    verify(body);
    if (i >= 2) samples.push(elapsed);
  }
  samples.sort((a, b) => a - b);
  console.log(`${path} median=${samples[5].toFixed(3)}ms`);
}

db.exec(`
  INSERT INTO inboxes (id, provider, address, auth_data, created_at)
    VALUES ('live', 'imap', 'live@example.test', '{}', '2026-01-01 00:00:00');
  INSERT INTO inbound_messages (id, recipient, received_at, created_at, subject)
    VALUES ('inbound:live', 'live@example.test', '2026-01-01 01:00:00', '2026-01-01 01:00:00', 'Hello');
`);
const verifyLive = (body: { messages: { id: string }[] }) => {
  assert.deepEqual(body.messages.map(m => m.id), ['inbound:live']);
};
console.log('1 inbox');
await measure('inbox/live/messages', verifyLive);
db.exec(`
  WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<50000)
  INSERT INTO inboxes (id, provider, address, auth_data, created_at, closed_at, status)
  SELECT 'box-' || i, 'imap', i || '@example.test', '{}', datetime('2025-01-01', '+' || i || ' minutes'),
    CASE WHEN i%10 != 0 THEN '2025-12-01 00:00:00' END,
    CASE WHEN i%10 = 0 THEN 'active' ELSE 'closed' END FROM seq;
`);
console.log('50001 inboxes / 5001 active');
await measure('inbox/live/messages', verifyLive);
await measure<InboxPage>('inboxes?page=1&pageSize=100', b => {
  assert.equal(b.total, 50001);
  assert.equal(b.inboxes.length, 100);
});
await measure<InboxPage>('inboxes?status=active&page=1&pageSize=1', b => {
  assert.equal(b.total, 5001);
  assert.deepEqual(b.inboxes.map(row => row.id), ['live']);
});
db.exec(`
  WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<200)
  INSERT INTO inboxes (id, provider, address, auth_data, created_at, closed_at, status)
  SELECT 'reuse-' || i, 'imap', 'live@example.test', '{}', datetime('2025-01-01', '+' || i || ' minutes'),
    datetime('2025-01-01', '+' || (i+1) || ' minutes'), 'closed' FROM seq;
`);
console.log('50201 inboxes / 200 prior leases of live address');
await measure('inbox/live/messages', verifyLive);
db.close();
