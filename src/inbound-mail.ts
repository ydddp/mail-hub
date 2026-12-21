import PostalMime from 'postal-mime';
import { messageExcerpt } from './code-extractor.js';
import { randomUUID } from 'node:crypto';
import { canonicalImapAddress, getDb, getRow, prepareCached } from './db.js';
import { parseInboxEndTimestamp, parseInboxStartTimestamp, type InboxMessageWindow } from './inbox-lifecycle.js';
import { MESSAGE_RECIPIENTS, type Message, type MessageDetail } from './providers/base.js';
import { parseTimestamp } from './time.js';
import { config } from './config.js';
import { hashApiKey, secureCompare } from './crypto.js';

export function managedKeyDigest(): string | undefined {
  return getRow<{ digest: string }>(getDb(), 'SELECT digest FROM worker_ingest_key WHERE id = 1')?.digest;
}

export function inboundConfigured(): boolean {
  return Boolean(config.inboundMailSecret || managedKeyDigest());
}

export function acceptsInboundKey(key: string): boolean {
  if (!key) return false;
  if (config.inboundMailSecret && secureCompare(key, config.inboundMailSecret)) return true;
  const digest = managedKeyDigest();
  return Boolean(digest && secureCompare(hashApiKey(key), digest));
}

export const INBOUND_MESSAGE_ID_PREFIX = 'inbound:';

export interface InboundMailMetadata {
  envelopeFrom?: string;
  envelopeTo: string;
  sourceMessageId?: string;
  smtpLeaseId?: string;
  // Validate the same lease again after asynchronous MIME parsing and immediately before INSERT.
  acceptRecipient?: (recipient: string) => boolean;
}

interface StoredInboundMessage {
  id: string;
  recipient: string;
  from_address: string;
  subject: string;
  excerpt: string;
  text: string;
  html: string;
  created_at: string;
}

function cleanHeader(value: unknown, maxLength = 2048): string {
  return typeof value === 'string' ? value.replace(/[\r\n]+/g, ' ').trim().slice(0, maxLength) : '';
}

function addressValue(value: unknown): string {
  if (!value || typeof value !== 'object' || !('address' in value)) return '';
  const address = (value as { address?: unknown }).address;
  return cleanHeader(address, 320);
}

function headerValue(headers: unknown, name: string): string {
  if (!Array.isArray(headers)) return '';
  const header = headers.find((entry) => entry && typeof entry === 'object'
    && typeof (entry as { key?: unknown }).key === 'string'
    && (entry as { key: string }).key.toLowerCase() === name);
  return cleanHeader(header && typeof header === 'object' ? (header as { value?: unknown }).value : undefined);
}

function canonicalRecipient(value: string): string {
  const recipient = value.trim();
  if (!/^[^@\s\x00-\x1f\x7f]+@[^@\s\x00-\x1f\x7f]+$/.test(recipient)) {
    throw new Error('Invalid inbound envelope recipient');
  }
  return canonicalImapAddress(recipient);
}

function receivedAt(value: unknown): string {
  const timestamp = parseTimestamp(value);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : new Date().toISOString();
}

function toMessage(row: StoredInboundMessage): Message {
  return {
    id: row.id,
    [MESSAGE_RECIPIENTS]: [row.recipient],
    from: row.from_address,
    subject: row.subject,
    excerpt: row.excerpt,
    // A sender-controlled Date must never decide which tenant owns a message.
    receivedAt: row.created_at,
  };
}

export async function ingestInboundMail(raw: Uint8Array, metadata: InboundMailMetadata): Promise<{ id: string; duplicate: boolean; recipient: string }> {
  const recipient = canonicalRecipient(metadata.envelopeTo);
  const parsed = await PostalMime.parse(raw);
  const headers = parsed.headers as unknown;
  const messageId = cleanHeader(metadata.sourceMessageId || headerValue(headers, 'message-id'));
  const sourceMessageId = metadata.smtpLeaseId && messageId ? `smtp:${metadata.smtpLeaseId}:${messageId}` : messageId;
  const from = addressValue(parsed.from) || cleanHeader(metadata.envelopeFrom, 320);
  const subject = cleanHeader(parsed.subject);
  const text = typeof parsed.text === 'string' ? parsed.text : '';
  const html = typeof parsed.html === 'string' ? parsed.html : '';
  const id = `${INBOUND_MESSAGE_ID_PREFIX}${randomUUID()}`;
  const received = receivedAt(parsed.date || headerValue(headers, 'date'));
  const db = getDb();

  if (metadata.acceptRecipient && !metadata.acceptRecipient(recipient)) throw new Error('Recipient lease changed');
  const inserted = db.prepare(`
    INSERT OR IGNORE INTO inbound_messages
      (id, source_message_id, recipient, from_address, subject, excerpt, text, html, received_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    sourceMessageId || null,
    recipient,
    from,
    subject,
    messageExcerpt(text, html),
    text,
    html,
    received,
  ).changes > 0;

  if (inserted) return { id, duplicate: false, recipient };
  const existing = sourceMessageId
    ? getRow<{ id: string }>(db, 'SELECT id FROM inbound_messages WHERE recipient = ? AND source_message_id = ?', recipient, sourceMessageId)
    : undefined;
  if (!existing) throw new Error('Inbound message was not stored');
  return { id: existing.id, duplicate: true, recipient };
}

export function listInboundMessages(address: string, lease: InboxMessageWindow, newestFirst = false): Message[] {
  const start = parseInboxStartTimestamp(lease.created_at);
  const end = parseInboxEndTimestamp(lease);
  if (lease.status === 'closed' && end === undefined) return [];

  // Worker arrivals are SQLite UTC seconds. Round BOTH bounds up to preserve
  // [start, end) for fractional leases and leave the indexed column bare.
  const params: (string | number)[] = [canonicalImapAddress(address)];
  let range = '';
  if (start) {
    range += " AND created_at >= datetime(?, 'unixepoch')";
    params.push(Math.ceil(start / 1000));
  }
  if (end !== undefined) {
    range += " AND created_at < datetime(?, 'unixepoch')";
    params.push(Math.ceil(end / 1000));
  }
  const rows = prepareCached(getDb(), `
    SELECT id, recipient, from_address, subject, excerpt, created_at
    FROM inbound_messages
    WHERE recipient = ?${range}
    ORDER BY created_at DESC, rowid DESC
    LIMIT 100
  `).all(...params) as StoredInboundMessage[];
  // Latest selection uses stable sorting, so keep insertion order descending on ties.
  return (newestFirst ? rows : rows.reverse()).map(toMessage);
}

export function getInboundMessage(address: string, id: string): MessageDetail | undefined {
  if (!id.startsWith(INBOUND_MESSAGE_ID_PREFIX)) return undefined;
  const recipient = canonicalImapAddress(address);
  const row = getRow<StoredInboundMessage>(getDb(), `
    SELECT id, recipient, from_address, subject, excerpt, text, html, created_at
    FROM inbound_messages
    WHERE id = ? AND recipient = ?
  `, id, recipient);
  if (!row) return undefined;
  return { ...toMessage(row), text: row.text || undefined, html: row.html || undefined };
}

export function purgeInboundMessages(retentionDays: number): number {
  return getDb().prepare(
    `DELETE FROM inbound_messages WHERE datetime(created_at) < datetime('now', ?)`,
  ).run(`-${Math.max(1, retentionDays)} days`).changes;
}
