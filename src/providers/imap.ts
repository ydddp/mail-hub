import { BaseProvider, PROVIDER, type InboxData, type Message, type MessageDetail } from './base.js';
import {
  fetchMessageDetailAcrossMailboxes,
  fetchMessagesAcrossMailboxes,
  testConnection,
  type ImapCreds,
} from './imap-core.js';
import { allRows, BLOCK_DOMAIN_SQL, canonicalImapAddress, getDb, getRow, IMAP_ADDRESS_KEY_SQL, overlappingImapLeaseIds } from '../db.js';
import { isMessageWithinInboxLifetime } from '../inbox-lifecycle.js';
import { ImapAddressConflictError, InvalidImapUsernameError, MessageNotFoundError, NoAssetCreatedError } from '../errors.js';
import { randomString } from '../utils.js';
import { randomUsername } from '../username-generator.js';
import { SMTP_BASE, SubdomainError } from '../subdomains.js';
import { isInboundMailLocalOnly } from '../config.js';
import { getInboundMessage, listInboundMessages } from '../inbound-mail.js';

interface ImapAccount {
  id: string;
  host: string;
  port: number;
  user: string;
  password: string;
  domain: string;
  tls: number;
  status: string;
}

// Explicit domain choices take precedence over the pre-console deployment flags.
export function domainDelivery(domain: string, delivery: string): 'worker' | 'imap' | 'auto' {
  if (delivery === 'worker' || delivery === 'imap') return delivery;
  return isInboundMailLocalOnly(`@${domain}`) ? 'worker' : 'auto';
}

export function inboxDelivery(address: string, apiBase?: string | null) {
  if (apiBase === SMTP_BASE) return 'worker'; // local-only even after issuance stops
  const domain = canonicalImapAddress(address.slice(address.lastIndexOf('@') + 1));
  const row = getRow<{ delivery: string }>(getDb(),
    `SELECT delivery FROM imap_accounts WHERE ${BLOCK_DOMAIN_SQL} = ? AND delivery != 'auto' LIMIT 1`, domain);
  return domainDelivery(domain, row?.delivery ?? 'auto');
}

type DomainAccount = Pick<ImapAccount, 'id' | 'domain' | 'host'> & { delivery: string };

function getActiveAccounts(): DomainAccount[] {
  return allRows<DomainAccount>(
    getDb(),
    `SELECT id, domain, host, delivery FROM imap_accounts WHERE status = 'active'`,
  );
}

function getAccountById(id: string): ImapAccount | undefined {
  return getRow<ImapAccount>(
    getDb(),
    `SELECT id, host, port, user, password, domain, tls, status FROM imap_accounts WHERE id = ? AND status = 'active'`,
    id,
  );
}

function getAccountByDomain(domain: string): DomainAccount | undefined {
  const canonical = canonicalImapAddress(domain);
  return getActiveAccounts().find((account) => canonicalImapAddress(account.domain) === canonical);
}

function credsFor(account: ImapAccount): ImapCreds {
  return {
    poolKey: `imap:${account.id}`,
    host: account.host,
    port: account.port,
    user: account.user,
    password: account.password,
    tls: account.tls === 1,
  };
}

/**
 * Draw a human-shaped username that no live inbox is already using.
 *
 * The human-shaped space is small enough (~7M) that a repeat is realistic.
 * Two live inboxes on one address would read each other's mail, because a
 * catch-all mailbox is sorted by exact To/Cc recipients.
 *
 * `gen` is injectable so the collision path can be tested without relying on
 * a lucky draw.
 */
export function generateUniqueUsername(domain: string, gen: () => string = randomUsername): string {
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = normalizeUsername(gen());
    if (!addressTaken(`${candidate}@${canonicalImapAddress(domain)}`)) return candidate;
  }
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = `${normalizeUsername(gen())}${randomString(4)}`;
    if (!addressTaken(`${candidate}@${canonicalImapAddress(domain)}`)) return candidate;
  }
  throw new ImapAddressConflictError();
}

function normalizeUsername(value: unknown): string {
  if (typeof value !== 'string') throw new InvalidImapUsernameError();
  const username = canonicalImapAddress(value);
  if (!username || /[@\s\x00-\x1f\x7f]/.test(username)) throw new InvalidImapUsernameError();
  return username;
}

function addressTaken(address: string): boolean {
  return !!getRow<{ one: number }>(getDb(), `
    SELECT 1 AS one FROM inboxes WHERE provider = 'imap' AND status = 'active'
      AND ${IMAP_ADDRESS_KEY_SQL} = ? LIMIT 1
  `, canonicalImapAddress(address));
}

export function assertImapInboxReadable(inbox: InboxData) {
  if (!inbox.address.trim()) throw new MessageNotFoundError();
  const db = getDb();
  const leases = allRows<{
    id: string; status: string; created_at: string; closed_at: string | null; expires_at: string | null; quarantined: number;
  }>(db, `
    SELECT id, status, created_at, closed_at, expires_at,
      EXISTS(SELECT 1 FROM imap_ambiguous_leases q WHERE q.inbox_id = inboxes.id) AS quarantined
    FROM inboxes WHERE provider = 'imap'
      AND ${IMAP_ADDRESS_KEY_SQL} = ?
  `, canonicalImapAddress(inbox.address));
  const ambiguous = overlappingImapLeaseIds(leases);
  for (const lease of leases) if (lease.quarantined) ambiguous.delete(lease.id);
  if (ambiguous.size) {
    const quarantine = db.prepare('INSERT OR IGNORE INTO imap_ambiguous_leases (inbox_id) VALUES (?)');
    db.transaction(() => { for (const id of ambiguous) quarantine.run(id); })();
  }
  const id = inbox.authData.inboxId;
  const active = leases.filter(lease => lease.status === 'active');
  const own = id ? leases.filter(lease => lease.id === id) : active.length ? active : leases;
  if ((id && own.length === 0) || own.some(lease => lease.quarantined || ambiguous.has(lease.id))) {
    throw new MessageNotFoundError();
  }
  return id ? own[0] : undefined;
}

export class ImapProvider extends BaseProvider {
  meta = {
    name: PROVIDER.IMAP,
    displayName: '域名邮箱 / Worker · IMAP',
    type: 'api' as const,
    tier: 'free' as const,
    trustLevel: 10,
    rateLimit: { createPerMinute: 60, pollPerMinute: 10 },
    retention: '24h',
    features: {
      customUsername: true,
      pollInbox: true,
      subdomains: true,
      realtime: false,
      attachments: true,
    },
  };

  async getDomains(): Promise<string[]> {
    const accounts = getActiveAccounts();
    return [...new Set(accounts.map((a) => canonicalImapAddress(a.domain)))];
  }

  async createInbox(opts?: { domain?: string; username?: string; subdomain?: string }): Promise<InboxData> {
    const specifiedUsername = opts && Object.hasOwn(opts, 'username') ? normalizeUsername(opts.username) : undefined;
    let account: DomainAccount | undefined;

    if (opts?.domain) {
      account = getAccountByDomain(opts.domain);
      if (!account && opts.subdomain) throw new SubdomainError();
      if (!account && inboxDelivery(`@${opts.domain}`) === 'worker') {
        throw new NoAssetCreatedError('Requested Worker domain is not available');
      }
    }
    if (!account) {
      const accounts = getActiveAccounts();
      if (accounts.length === 0) throw new NoAssetCreatedError('No active IMAP accounts configured');
      account = accounts[Math.floor(Math.random() * accounts.length)];
    }

    const parent = canonicalImapAddress(account.domain);
    const domain = opts?.subdomain ? `${opts.subdomain}.${parent}` : parent;
    const username = specifiedUsername ?? generateUniqueUsername(domain);
    if (opts?.subdomain && (username.length > 64 || username.length + domain.length > 253 || !/^[a-z0-9_+-]+(?:\.[a-z0-9_+-]+)*$/.test(username))) {
      throw new InvalidImapUsernameError();
    }
    const address = canonicalImapAddress(`${username}@${domain}`);
    if (addressTaken(address)) throw new ImapAddressConflictError();

    return {
      address,
      authData: {
        imapAccountId: account.id,
        username,
        domain,
      },
      provider: this.meta.name,
      apiBase: opts?.subdomain ? SMTP_BASE : domainDelivery(domain, account.delivery) === 'worker' ? 'worker://inbound' : `imap://${account.host}`,
    };
  }

  async getMessages(inbox: InboxData): Promise<Message[]> {
    const lease = assertImapInboxReadable(inbox);
    const address = canonicalImapAddress(inbox.address);
    if (inboxDelivery(address, inbox.apiBase) === 'worker') {
      if (!lease) throw new MessageNotFoundError();
      return listInboundMessages(address, lease);
    }
    const account = getAccountById(inbox.authData.imapAccountId);
    if (!account) throw new Error(`IMAP account ${inbox.authData.imapAccountId} not found`);
    // Junk too: a catch-all domain forwarded into someone else's mailbox is
    // the classic DMARC-misaligned sender, so the receiving server junking a
    // verification mail is routine rather than exceptional.
    return fetchMessagesAcrossMailboxes(credsFor(account), { or: [{ to: address }, { cc: address }] }, {
      recipient: address,
      strictRecipient: true,
    });
  }

  async getMessage(inbox: InboxData, messageId: string): Promise<MessageDetail> {
    const lease = assertImapInboxReadable(inbox);
    const address = canonicalImapAddress(inbox.address);
    if (inboxDelivery(address, inbox.apiBase) === 'worker') {
      if (!lease) throw new MessageNotFoundError();
      const local = getInboundMessage(address, messageId);
      if (!local || !isMessageWithinInboxLifetime(local.receivedAt, lease)) throw new MessageNotFoundError();
      return local;
    }
    const account = getAccountById(inbox.authData.imapAccountId);
    if (!account) throw new Error(`IMAP account ${inbox.authData.imapAccountId} not found`);
    // A UID names a message in the whole catch-all mailbox, not in this inbox.
    return fetchMessageDetailAcrossMailboxes(credsFor(account), messageId, {
      recipient: address,
      strictRecipient: true,
      allowBareUid: true,
    });
  }
}

export async function testImapConnection(account: ImapAccount): Promise<{ ok: boolean; error?: string }> {
  return testConnection(credsFor(account));
}
