import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { canonicalImapAddress, getDb, IMAP_ADDRESS_KEY_SQL } from '../../src/db.js';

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
