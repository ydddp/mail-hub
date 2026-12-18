import { Hono } from 'hono';
import { config } from '../config.js';
import { secureCompare } from '../crypto.js';
import { errorMessage } from '../errors.js';
import { ingestInboundMail } from '../inbound-mail.js';
import type { AdminEnv } from './admin.js';

const INBOUND_BODY_LIMIT_BYTES = 25 * 1024 * 1024;

async function readBodyWithinLimit(request: Request): Promise<Uint8Array | null> {
  const declared = Number(request.headers.get('content-length'));
  if (declared > INBOUND_BODY_LIMIT_BYTES) return null;
  if (!request.body) return new Uint8Array();

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > INBOUND_BODY_LIMIT_BYTES) {
      void reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }

  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

export const inboundRoutes = new Hono<AdminEnv>();

inboundRoutes.post('/inbound-mail', async (c) => {
  if (!config.inboundMailSecret) {
    return c.json({ error: 'Inbound mail ingestion is not configured' }, 503);
  }

  const suppliedSecret = c.req.header('X-Mail-Hub-Secret') || '';
  if (!suppliedSecret || !secureCompare(suppliedSecret, config.inboundMailSecret)) {
    return c.json({ error: 'Unauthorized' }, 401);
  }

  const envelopeTo = c.req.header('X-Inbound-To') || '';
  if (!envelopeTo) return c.json({ error: 'Missing X-Inbound-To header' }, 400);

  try {
    const raw = await readBodyWithinLimit(c.req.raw);
    if (!raw) return c.json({ error: `Request body exceeds the ${INBOUND_BODY_LIMIT_BYTES}-byte limit` }, 413);
    if (raw.byteLength === 0) return c.json({ error: 'Inbound message body is empty' }, 400);
    const result = await ingestInboundMail(raw, {
      envelopeTo,
      envelopeFrom: c.req.header('X-Inbound-From') || undefined,
      sourceMessageId: c.req.header('X-Inbound-Message-Id') || undefined,
    });
    return c.json({ ok: true, ...result }, 200);
  } catch (error) {
    const message = errorMessage(error);
    if (/^Invalid inbound envelope recipient$|^Inbound message was not stored$/.test(message)) {
      return c.json({ error: message }, 400);
    }
    return c.json({ error: 'Failed to parse inbound message' }, 422);
  }
});
