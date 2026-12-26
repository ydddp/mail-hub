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
});
