import { serve } from '@hono/node-server';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { app, authHeaders } from './helpers/http.js';
import { getDb } from '../src/db.js';
import { createGateway } from '../src/smtp-gateway.js';

const key = 'local-only-smtp-test-secret-32-bytes';
const address = 'alex@west.example.com';
const raw = 'From: Team <sender@example.net>\r\nTo: nobody@example.net\r\nSubject: Your verification code is 987654\r\n\r\nYour verification code is 987654\r\n';
const post = (action: string, body: string, secret = key, lease = '') => app.request(`/internal/smtp/${action}`, {
  method: 'POST', headers: { 'X-SMTP-Secret': secret, 'X-Inbound-To': address, 'X-SMTP-Lease': lease }, body,
});
beforeEach(() => {
  vi.stubEnv('SMTP_GATEWAY_SECRET', key);
  getDb().exec(`INSERT INTO smtp_domains(domain,mx,enabled) VALUES ('example.com','mx.example.net',0);
    INSERT INTO inboxes (id,provider,address,auth_data,api_base,expires_at)
    VALUES ('abc','imap','alex@west.example.com','{}','smtp://inbound',datetime('now','+1 hour'))`);
});
afterEach(() => vi.unstubAllEnvs());

it('rejects wrong credentials, stale lease and expired recipient; Worker cannot inject SMTP mail', async () => {
  expect((await post('recipient','','inbound-secret')).status).toBe(401);
  expect((await post('recipient','')).status).toBe(200);
  expect((await post('deliver',raw,key,'old')).status).toBe(409);
  expect((await app.request('/internal/inbound-mail', {method:'POST',headers:{'X-Mail-Hub-Secret':'inbound-secret','X-Inbound-To':address},body:raw})).status).toBe(409);
  getDb().exec("UPDATE inboxes SET expires_at=datetime('now','-1 second')");
  expect((await post('recipient','')).status).toBe(404);
  expect((await post('deliver',raw,key,'abc')).status).toBe(409);
  expect(getDb().prepare('SELECT * FROM inbound_messages').get()).toBeUndefined();
});

it('deduplicates within a lease but not across tenants using the same address', async () => {
  const db = getDb();
  db.exec(`UPDATE inboxes SET created_at=datetime('now','-60 seconds')`);
  const message = 'Message-ID: <repeat@example.net>\r\n'+raw;
  for (const id of ['abc','abc','next']) {
    if (id==='next') db.exec(`UPDATE inboxes SET status='closed',closed_at=datetime('now','-30 seconds');
      UPDATE inbound_messages SET created_at=datetime('now','-45 seconds');
      INSERT INTO inboxes (id,provider,address,auth_data,api_base,created_at,expires_at)
      VALUES ('next','imap','alex@west.example.com','{}','smtp://inbound',datetime('now','-5 seconds'),datetime('now','+1 hour'))`);
    expect((await post('deliver',message,key,id)).status).toBe(200);
  }
  expect(db.prepare('SELECT count(*) AS n FROM inbound_messages').get()).toEqual({n:2});
  const get = async (id:string) => (await (await app.request('/api/inbox/'+id+'/code',{headers:authHeaders()})).json()).messageId;
  const first = await get('abc'); const second = await get('next');
  expect(first).toBeTruthy(); expect(second).toBeTruthy(); expect(first).not.toBe(second);
  expect((await app.request('/api/inbox/next/messages/'+first,{headers:authHeaders()})).status).toBe(404);
});

it('SMTP over real loopback rejects relay, accepts a live lease after disable and extracts its code', async () => {
  const web = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
  await once(web, 'listening');
  const port = (web.address() as {port:number}).port;
  const smtp = createGateway({ origin: `http://127.0.0.1:${port}`, mx:'mx.example.net', secret: key });
  await new Promise<void>(resolve => smtp.listen(0,'127.0.0.1',resolve));
  const client = createConnection((smtp.server.address() as {port:number}).port,'127.0.0.1');
  const lines = createInterface({input:client,crlfDelay:Infinity})[Symbol.asyncIterator]();
  async function command(line: string, code: number) {
    if (line) client.write(line+'\r\n');
    expect((await lines.next()).value).toMatch(new RegExp(`^${code} `));
  }
  try {
    await command('',220); await command('HELO client.example',250);
    await command('MAIL FROM:<sender@example.net>',250);
    await command('RCPT TO:<someone@elsewhere.example>',550);
    await command(`RCPT TO:<${address}>`,250);
    await command('DATA',354); await command(raw+'.',250); await command('QUIT',221);
    const response = await app.request('/api/inbox/abc/code', { headers: authHeaders() });
    const { codes } = await response.json();
    expect(codes.map((code: {value:string}) => code.value)).toContain('987654');
    expect(getDb().prepare('SELECT recipient FROM inbound_messages').all()).toEqual([{recipient:address}]);
  } finally {
    client.destroy(); smtp.close(); web.close();
  }
});
