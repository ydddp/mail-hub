import dns from 'node:dns/promises';
import { customAlphabet } from 'nanoid';
import { allRows, BLOCK_DOMAIN_SQL, canonicalImapAddress, getDb, getRow } from './db.js';
import { NoAssetCreatedError } from './errors.js';
import { dictionaryLabels, validLabel } from './subdomain-words.js';

export interface SubdomainOptions {
  subdomain?: string;
  subdomainMode?: 'none' | 'random' | 'dictionary' | 'mixed';
  subdomainRatio?: number;
  subdomainReuse?: boolean;
  subdomainMaxUses?: number;
}
export class SubdomainError extends NoAssetCreatedError {
  constructor(message = 'No available SMTP subdomain', readonly status: 400 | 409 = 409) { super(message); }
}
export const SMTP_BASE = 'smtp://inbound';
const randomLabel = customAlphabet('abcdefghijklmnopqrstuvwxyz0123456789', 8);

export function childRequest(o: SubdomainOptions & { provider?: string; domain?: string }) {
  const { subdomain: raw, subdomainMode: mode, subdomainRatio: ratio, subdomainReuse: reuse, subdomainMaxUses: max } = o;
  const hasOptions = [mode, ratio, reuse, max].some(x => x !== undefined);
  if (!hasOptions && (raw === undefined || o.provider === 'yyds')) return;
  const label = typeof raw === 'string' ? raw.toLowerCase() : raw;
  if ((o.provider !== undefined && o.provider !== 'imap') || (o.domain !== undefined && (typeof o.domain !== 'string' || !o.domain.trim()))
      || (raw !== undefined && (!validLabel(label) || mode !== undefined))
      || (raw === undefined && !['none', 'random', 'dictionary', 'mixed'].includes(mode ?? ''))
      || (ratio !== undefined && (mode !== 'mixed' || !Number.isFinite(ratio) || ratio < 0 || ratio > 1))
      || (reuse !== undefined && (typeof reuse !== 'boolean' || mode === 'none'))
      || (max !== undefined && (!reuse || !Number.isSafeInteger(max) || max < 1))) {
    throw new SubdomainError('Invalid subdomain options', 400);
  }
  if (mode === 'none' || (mode === 'mixed' && Math.random() >= (ratio ?? 0.5))) return;
  return { label, random: mode === 'random', max: reuse ? max ?? Number.MAX_SAFE_INTEGER : 1 };
}

export async function mxMatches(name: string, mx: string, allowMissing = false) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const entries = await Promise.race([dns.resolveMx(name), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('DNS timeout')), 3000);
    })]);
    return entries.length ? entries.every(e => e.exchange.toLowerCase().replace(/\.$/, '') === mx) : allowMissing;
  } catch (e) {
    if (['ENOTFOUND','ENODATA'].includes((e as NodeJS.ErrnoException).code ?? '')) return allowMissing;
    throw new SubdomainError('Subdomain DNS lookup failed');
  } finally { clearTimeout(timer); }
}

const available = `s.enabled=1 AND EXISTS (SELECT 1 FROM smtp_gateway g WHERE g.mx=s.mx AND g.seen_at>datetime('now','-90 seconds'))
  AND EXISTS (SELECT 1 FROM imap_accounts WHERE status='active' AND ${BLOCK_DOMAIN_SQL}=s.domain)`;

export interface Allocation { domain: string; label: string; max: number; mx: string }
export async function allocateChild(request: NonNullable<ReturnType<typeof childRequest>>, requested: string | undefined, blocked: (domain: string) => boolean): Promise<Allocation> {
  const db = getDb();
  const parents = allRows<{ domain: string; mx: string; excluded: string }>(db, `SELECT domain, mx, excluded FROM smtp_domains s
    WHERE ${available}`)
    .filter(p => (!requested || p.domain === canonicalImapAddress(requested)) && !blocked(p.domain));
  const start = Math.floor(Math.random() * parents.length);
  const labels = request.label ? [request.label] : request.random ? Array.from({ length: 32 }, () => randomLabel()) : dictionaryLabels();
  const used = db.prepare('SELECT 1 FROM smtp_labels WHERE domain=? AND label=? AND uses>=?');
  const registered = new Set(allRows<{ domain: string }>(db, 'SELECT domain FROM imap_accounts').map(r => canonicalImapAddress(r.domain)));
  let checks = 0;
  for (let i = 0; i < parents.length; i++) {
    const { domain, mx, excluded } = parents[(start + i) % parents.length];
    const reserved = new Set<string>(JSON.parse(excluded));
    for (const label of labels) {
      const full = `${label}.${domain}`;
      if (full.length > 253 || reserved.has(label) || registered.has(full) || blocked(full) || used.get(domain, label, request.max)) continue;
      if (++checks > 8) throw new SubdomainError('Subdomain MX checks exhausted');
      if (await mxMatches(full, mx)) return { domain, label, max: request.max, mx };
    }
  }
  throw new SubdomainError();
}

// Runs inside the inbox INSERT transaction, after all async work. Never charge a failed allocation.
export function claimChild({ domain, label, max, mx }: Allocation) {
  const db = getDb();
  const row = getRow<{ excluded: string }>(db, `SELECT excluded FROM smtp_domains s WHERE ${available} AND s.domain=? AND s.mx=?`, domain, mx);
  if (!row || JSON.parse(row.excluded).includes(label)
      || db.prepare(`SELECT 1 FROM imap_accounts WHERE ${BLOCK_DOMAIN_SQL}=?`).get(`${label}.${domain}`)
      || !db.prepare(`INSERT INTO smtp_labels (domain,label,uses) VALUES (?,?,1)
        ON CONFLICT(domain,label) DO UPDATE SET uses=uses+1 WHERE uses < CAST(? AS INTEGER)`).run(domain, label, max).changes) {
    throw new SubdomainError('Subdomain unavailable or reuse limit reached');
  }
}
