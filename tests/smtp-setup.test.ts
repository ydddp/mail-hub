import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import dns from 'node:dns/promises';
import { app, jsonHeaders, authHeaders } from './helpers/http.js';
import { getDb } from '../src/db.js';
import { config } from '../src/config.js';

const domain = 'example.com';
const mx = 'mx.example.net';
const key = 'local-only-smtp-test-secret-32-bytes';
const token = 'cf-test-preview-only';
const zoneId = 'a'.repeat(32);
const endpoint = '/api/imap/smtp/';
const post = (action: string, body: object = {}) => app.request(endpoint + action, { method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ domain, ...body }) });
const gateway = (action: string, headers: Record<string,string>, body = '') => app.request('/internal/smtp/'+action, { method:'POST',headers:{'X-SMTP-Secret':key,...headers},body });
const existing = { id: 'b'.repeat(32), name:'*.'+domain, type:'MX', content:mx, priority:10, modified_on:'1' };
let records: typeof existing[];
let writes: string[];
const initial = config.apiSecret;
beforeEach(async () => {
  vi.stubEnv('SMTP_GATEWAY_SECRET',key);
  getDb().prepare(`INSERT INTO imap_accounts(id,domain,delivery,host,port,user,password) VALUES('one',?,'worker','',0,'','')`).run(domain);
  vi.spyOn(dns,'resolveMx').mockResolvedValue([{exchange:mx,priority:10}]);
  await gateway('heartbeat', {'X-SMTP-MX':mx});
  records=[]; writes=[];
  vi.stubGlobal('fetch',vi.fn(async (url: string, init: RequestInit) => {
    expect(init.redirect).toBe('error');
    expect(url).toMatch(/^https:\/\/api\.cloudflare\.com\/client\/v4\/zones/);
    const method = init.method || 'GET';
    if (method !== 'GET') writes.push(method);
    const result = method==='DELETE' ? {id: existing.id} : method==='POST' ? existing : url.includes('/dns_records') ? records : [{id:zoneId,name:domain,status:'active'}];
    if (method==='POST') records.push(existing);
    return Response.json({success:true,result});
  }));
});
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllGlobals();vi.unstubAllEnvs();config.apiSecret=initial;});
async function apply(useToken = false) {
  const input = useToken ? {token} : {};
  const preview = await post('preview',input);
  expect(preview.status).toBe(200);
  const plan = await preview.json();
  expect(JSON.stringify(plan)).not.toContain(token);
  expect(writes).toEqual([]);
  expect((await post('apply',{...input,confirmation:'wrong'})).status).toBe(409);
  expect(writes).toEqual([]);
  return post('apply',{ ...input,confirmation:plan.confirmation });
}
it('requires an authenticated administrator and live gateway; rejects unrelated domains', async () => {
  expect((await app.request(endpoint+'status')).status).toBe(401);
  expect((await post('preview',{domain:'elsewhere.test',token})).status).toBe(409);
  getDb().exec('DELETE FROM smtp_gateway');
  expect((await post('preview')).status).toBe(409);
  config.apiSecret='';
  expect((await post('preview')).status).toBe(403);
});
it('manual preflight rejects an unrelated wildcard MX before confirmation', async () => {
  vi.mocked(dns.resolveMx).mockResolvedValueOnce([{exchange:'other.example',priority:10}]);
  expect((await post('preview')).status).toBe(409);
  expect(writes).toEqual([]);
});
it('manual: requires exact probe and MX before activation; disabling and detaching are separate', async () => {
  expect((await apply()).status).toBe(200);
  vi.mocked(dns.resolveMx).mockResolvedValueOnce([]);
  expect((await post('verify')).status).toBe(409);
  const probe = await (await post('verify')).json();
  expect(probe.address).toMatch(/^mh-check-[a-f0-9]+@[^.]+\.example\.com$/);
  const headers = {'X-Inbound-To':probe.address,'X-SMTP-Lease':'probe'};
  expect((await gateway('deliver',headers,'Subject: test\r\n\r\nOK')).status).toBe(200);
  expect((await gateway('deliver',headers,'again')).status).toBe(409);
  expect((await (await post('verify')).json()).enabled).toBe(true);
  expect(getDb().prepare('SELECT * FROM inbound_messages').all()).toEqual([]);
  expect((await post('detach',{confirm:true})).status).toBe(409);
  expect((await post('disable',{confirm:true})).status).toBe(200);
  expect((await post('verify')).status).toBe(409);
  expect((await app.request('/api/imap/accounts/one',{method:'DELETE',headers:authHeaders()})).status).toBe(409);
  getDb().exec(`INSERT INTO inboxes(id,provider,address,auth_data,api_base,expires_at) VALUES('abc','imap','x@east.example.com','{}','smtp://inbound',datetime('now','+1 hour'))`);
  expect((await post('detach',{confirm:true})).status).toBe(409);
  getDb().exec(`UPDATE inboxes SET status='closed'`);
  expect((await post('detach',{confirm:true})).status).toBe(200);
  expect(writes).toEqual([]);
});
it('CF creates only the confirmed wildcard; modified records cannot be deleted', async () => {
  const res = await apply(true); expect(res.status).toBe(200);
  expect(writes).toEqual(['POST']);
  await post('disable',{confirm:true});
  records[0]={...existing,modified_on:'2'};
  expect((await post('detach',{token,confirm:true})).status).toBe(409);
  expect(writes).toEqual(['POST']);
  records[0]=existing;
  expect((await post('detach',{token,confirm:true})).status).toBe(200);
  expect(writes).toEqual(['POST','DELETE']);
});
it('never overwrites another wildcard or claims ownership of a pre-existing record',async()=>{
  records.push({...existing,content:'other.example'});
  expect((await post('preview',{token})).status).toBe(409);
  records[0]=existing;
  expect((await apply(true)).status).toBe(200);
  await post('disable',{confirm:true});
  expect((await post('detach',{token,confirm:true})).status).toBe(200);
  expect(writes).toEqual([]);
});
it('rejects a changed plan without making a CF write',async()=>{
  const {confirmation}=await (await post('preview',{token})).json();
  records.push({...existing,name:'team.example.com',type:'A'});
  expect((await post('apply',{token,confirmation})).status).toBe(409);
  expect(writes).toEqual([]);
});
