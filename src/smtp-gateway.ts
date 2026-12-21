import { SMTPServer } from 'smtp-server';
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';

interface Options { origin: string; secret: string; mx: string; tls?: { key: Buffer; cert: Buffer } }
const limit = 5 * 1024 * 1024;
const failure = (responseCode: number, message: string) => Object.assign(new Error(message), { responseCode });
const transient = () => failure(451, 'Temporary intake failure, try again later');

// No DB, provider credentials, forwarding or spool on the SMTP host. The sending MTA owns retries.
export function createGateway({ origin, secret, mx, tls }: Options) {
  const url = new URL(origin);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname))) {
    throw new Error('SMTP intake requires HTTPS or loopback');
  }
  if (!secret || secret.length < 32 || !mx || !/^[a-z0-9.-]+\.[a-z]+$/.test(mx)) throw new Error('Invalid SMTP gateway configuration');
  const post = (path: string, headers: Record<string, string>, body?: BodyInit) => fetch(new URL(`/internal/smtp/${path}`, url), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000), headers: { 'X-SMTP-Secret': secret, ...headers }, body,
  });
  const leases = new WeakMap<object, string>();
  const smtp = new SMTPServer({
    name: mx, ...tls, authOptional: true, disabledCommands: tls ? ['AUTH'] : ['AUTH','STARTTLS'],
    disableReverseLookup: true, size: limit, rejectOversized: true, socketTimeout: 30_000, maxClients: 16,
    maxRecipients: 1, maxAllowedUnauthenticatedCommands: 30, maxCommandLength: 1024,
    onRcptTo({ address }, session, done) {
      if (session.envelope.rcptTo.length) return done(failure(452, 'One recipient per transaction'));
      if (!/^[\x21-\x7e]{3,254}$/.test(address)) return done(failure(550, 'Unknown recipient'));
      post('recipient', { 'X-Inbound-To': address }).then(async response => {
        if (response.status === 404) return done(failure(550, 'Unknown recipient'));
        if (!response.ok) return done(transient());
        const { lease } = await response.json() as { lease: string };
        if (!lease) return done(transient());
        leases.set(session, lease);
        done();
      }).catch(() => done(transient()));
    },
    onData(stream, session, done) {
      const chunks: Buffer[] = [];
      let bytes = 0;
      const lease = leases.get(session);
      leases.delete(session);
      const { rcptTo, mailFrom } = session.envelope;
      stream.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes <= limit) chunks.push(chunk);
      });
      stream.once('error', () => done(transient()));
      stream.once('end', () => {
        if (stream.sizeExceeded || bytes > limit) return done(failure(552, 'Message too large'));
        if (!lease || rcptTo.length !== 1 || !bytes) return done(failure(554, 'Invalid transaction'));
        post('deliver', {
          'X-Inbound-To': rcptTo[0].address, 'X-SMTP-Lease': lease, 'Content-Type': 'message/rfc822',
          ...(mailFrom && /^[\x21-\x7e]{1,254}$/.test(mailFrom.address) ? { 'X-Inbound-From': mailFrom.address } : {}),
        }, Buffer.concat(chunks)).then(async response => {
          if (response.status === 409) return done(failure(550, 'Recipient expired'));
          if (response.status === 413) return done(failure(552, 'Message too large'));
          if (!response.ok || !(await response.json() as { ok?: boolean }).ok) return done(transient());
          done(null, 'Accepted');
        }).catch(() => done(transient()));
      });
    },
  });
  function heartbeat() {
    post('heartbeat', { 'X-SMTP-MX': mx }).then(r => {
      if (!r.ok) console.warn('SMTP heartbeat rejected:', r.status);
    }).catch(() => console.warn('SMTP intake unavailable'));
  }
  smtp.server.once('listening', () => {
    heartbeat();
    const timer = setInterval(heartbeat, 30_000);
    timer.unref();
    smtp.server.once('close', () => clearInterval(timer));
  });
  smtp.on('error', () => console.error('SMTP listener error'));
  return smtp;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  const gateway = createGateway({
    origin: env.SMTP_HUB_ORIGIN || 'http://127.0.0.1:3100', secret: env.SMTP_GATEWAY_SECRET || '', mx: env.SMTP_MX || '',
    tls: env.SMTP_TLS_KEY || env.SMTP_TLS_CERT ? { key: readFileSync(env.SMTP_TLS_KEY!), cert: readFileSync(env.SMTP_TLS_CERT!) } : undefined,
  });
  gateway.server.on('error', () => { process.exitCode = 1; });
  gateway.listen(Number(env.SMTP_PORT || 2525), env.SMTP_HOST || '127.0.0.1', () => console.info('SMTP gateway listening'));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => gateway.close());
}
