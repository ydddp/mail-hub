import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { extractCodes } from '../../src/code-extractor.js';
import { decodeBody, selectBodyParts, type BodyNode } from '../../src/providers/imap-core.js';
import { buildAliasAddress, stripPlusTag } from '../../src/providers/outlook.js';
import { canonicalImapAddress, getDb, IMAP_ADDRESS_KEY_SQL } from '../../src/db.js';
import { randomSecret } from '../../src/crypto.js';

function assignPartNumbers(node: BodyNode, prefix = '1'): BodyNode {
  if (!node.childNodes?.length) return { ...node, part: prefix };
  return {
    ...node,
    part: prefix,
    childNodes: node.childNodes.map((child, idx) => assignPartNumbers(child, `${prefix}.${idx + 1}`)),
  };
}

const arbBodyNode: fc.Arbitrary<BodyNode> = fc.letrec((tie) => ({
  leaf: fc.record({
    part: fc.constant('1'),
    type: fc.constantFrom('text/plain', 'text/html', 'TEXT/PLAIN', 'TEXT/HTML', 'application/pdf', 'image/png'),
    disposition: fc.constantFrom(undefined, 'inline', 'attachment', 'ATTACHMENT'),
  }),
  node: fc.oneof(
    { depthSize: 'small' },
    tie('leaf'),
    fc.record({
      part: fc.constant('1'),
      type: fc.constantFrom('multipart/alternative', 'multipart/mixed'),
      disposition: fc.constantFrom(undefined, 'inline', 'attachment', 'ATTACHMENT'),
      childNodes: fc.array(tie('node'), { minLength: 1, maxLength: 3 }),
    }),
  ),
})).node.map((n) => assignPartNumbers(n as BodyNode));

function collectAttachmentParts(node: BodyNode, insideAttachment = false, out = new Set<string>()): Set<string> {
  const isAttachment = insideAttachment || (node.disposition ?? '').toLowerCase() === 'attachment';
  if (!node.childNodes?.length) {
    if (isAttachment && node.part) out.add(node.part);
    return out;
  }
  for (const child of node.childNodes) {
    collectAttachmentParts(child, isAttachment, out);
  }
  return out;
}

describe('Property tests: parsers, MIME structure & address invariants (7702670, 68a3b59, 8c4c376, 72110bf)', () => {
  it('7702670: extractCodes single-pass decodes HTML entities, sorts by confidence, and deduplicates', () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z0-9]{4,12}$/),
        fc.stringMatching(/^[a-z0-9]{4,12}$/),
        (token, lang) => {
          const html = `<a href="https://example.com/verify?token=${token}&amp;lang=${lang}&amp;double=&#38;amp;">Verify</a>`;
          const codes = extractCodes({ subject: '', html });
          const link = codes.find((c) => c.type === 'link');
          expect(link).toBeDefined();
          expect(link!.value).toBe(`https://example.com/verify?token=${token}&lang=${lang}&double=&amp;`);

          for (let i = 1; i < codes.length; i++) {
            expect(codes[i - 1].confidence).toBeGreaterThanOrEqual(codes[i].confidence);
          }
          expect(new Set(codes.map((c) => c.value)).size).toBe(codes.length);
          expect(codes.every((c) => c.confidence >= 0 && c.confidence <= 1)).toBe(true);
        },
      ),
      { numRuns: 100 },
    );
  });

  it('7702670: extractCodes never extracts years, unsubscribe links, or non-http links', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 2020, max: 2039 }),
        fc.stringMatching(/^[a-z0-9]{3,10}$/),
        (year, id) => {
          const codes = extractCodes({
            subject: `Year ${year}`,
            html: `<a href="https://example.com/unsubscribe?id=${id}">Unsub</a><a href="mailto:a@b.com?verify=1">Mail</a>`,
          });
          expect(codes).toEqual([]);
        },
      ),
      { numRuns: 50 },
    );
  });

  it('68a3b59: selectBodyParts never picks parts inside attachment subtrees', () => {
    fc.assert(
      fc.property(arbBodyNode, (tree) => {
        const forbidden = collectAttachmentParts(tree);
        const selected = selectBodyParts(tree);
        if (selected.text !== undefined) expect(forbidden.has(selected.text)).toBe(false);
        if (selected.html !== undefined) expect(forbidden.has(selected.html)).toBe(false);
      }),
      { numRuns: 100 },
    );
  });

  it('68a3b59: decodeBody never throws on arbitrary buffers and charset labels', () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 64 }), fc.string({ maxLength: 24 }), (bytes, charset) => {
        const out = decodeBody(Buffer.from(bytes), charset);
        expect(typeof out).toBe('string');
      }),
      { numRuns: 100 },
    );
  });

  it('8c4c376: buildAliasAddress respects RFC 5321 <=64 local-part, no trailing/consecutive dots, and round-trips stripPlusTag', () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z0-9]{1,30}$/),
        fc.stringMatching(/^[a-z0-9.-]{1,10}\.[a-z]{2,6}$/),
        fc.string({ maxLength: 40 }),
        (local, domain, tag) => {
          const email = `${local}@${domain}`;
          const alias = buildAliasAddress(email, tag);
          if (alias !== null) {
            const at = alias.lastIndexOf('@');
            const localPart = alias.slice(0, at);
            const plus = localPart.indexOf('+');
            const cleanTag = localPart.slice(plus + 1);
            expect(localPart.length).toBeLessThanOrEqual(64);
            expect(cleanTag).toMatch(/^[a-z0-9._-]+$/);
            expect(cleanTag.endsWith('.')).toBe(false);
            expect(cleanTag.includes('..')).toBe(false);
            expect(stripPlusTag(alias)).toBe(stripPlusTag(email));
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it('canonicalImapAddress in JS matches SQLite IMAP_ADDRESS_KEY_SQL for non-NUL strings', () => {
    const stmt = getDb().prepare(`WITH v(address) AS (SELECT ?) SELECT ${IMAP_ADDRESS_KEY_SQL} AS k FROM v`);
    const safeChar = fc.oneof(
      fc.constantFrom(' ', '\t', '\n', '\r', '@', 'A', 'Z', 'a', 'z', '0', '.', '+', '\u00A0', '\u3000', 'É', 'é', 'ü', '中'),
      fc.string({ minLength: 1, maxLength: 1 }).filter((c) => c !== '\0'),
    );
    fc.assert(
      fc.property(fc.array(safeChar, { maxLength: 24 }).map((a) => a.join('')), (raw) => {
        const sqlRow = stmt.get(raw) as { k: string };
        // SQLite trim() strips whitespace characters matching JS; NUL is truncated by SQLite C-strings.
        expect(canonicalImapAddress(raw)).toBe(sqlRow.k);
      }),
      { numRuns: 100 },
    );
  });

  it('72110bf: randomSecret produces exact base64url length over URL-safe charset', () => {
    fc.assert(
      fc.property(fc.integer({ min: 8, max: 64 }), (bytes) => {
        const s = randomSecret(bytes);
        expect(s).toHaveLength(Math.ceil((bytes * 4) / 3));
        expect(s).toMatch(/^[A-Za-z0-9_-]+$/);
      }),
      { numRuns: 50 },
    );
  });
});
