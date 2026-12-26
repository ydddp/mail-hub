import { describe, expect, it, vi } from 'vitest';
import type { TestModule, TestRunEndReason, Vitest } from 'vitest/node';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'path';
import { config } from '../src/config.js';
import { backupDb, deleteBackup, getDb, listBackups } from '../src/db.js';
import { trustTokenPath } from '../src/providers/icloud-auth.js';
import { assertTestPath, createTestDirectory, removeTestPath } from './helpers/test-storage.js';
import { TestStorageReporter } from './test-storage-reporter.js';

describe('test storage isolation', () => {
  // Loading application modules must already be safe: many suites import
  // config before their first hook, when a late DB_PATH override cannot help.
  it('selects an absolute, unique OS temporary root before application imports', () => {
    const root = process.env.MAIL_HUB_TEST_ROOT;
    expect(root).toBeTypeOf('string');
    expect(isAbsolute(root!)).toBe(true);
    expect(relative(resolve(tmpdir()), resolve(root!))).toMatch(/^mail-hub-vitest-[^\\/]+$/);
    expect(basename(root!)).toMatch(/^mail-hub-vitest-/);
    expect(isAbsolute(config.dbPath)).toBe(true);
    expect(relative(root!, config.dbPath)).not.toMatch(/^\.\.(?:[\\/]|$)/);
    expect(config.dbPath).not.toBe(resolve('data/test-mail.db'));
    expect(dirname(config.dbPath)).not.toBe(root);
    expect(assertTestPath(join(dirname(config.dbPath), 'backups'))).toBeTruthy();
    expect(assertTestPath(trustTokenPath('isolated@icloud.com'))).toBeTruthy();
  });

  // Writes and cleanup use the same containment check. A root-prefix lookalike
  // or relative path must never authorize a write/delete in user storage.
  it.each(['workspace', 'parent', 'prefix-lookalike', 'relative', 'run-root'])(
    'refuses %s paths before writing or deleting them', (kind) => {
      const root = process.env.MAIL_HUB_TEST_ROOT!;
      const paths: Record<string, string> = {
        workspace: resolve('data/backups/operator-sentinel.db'),
        parent: resolve(root, '..', 'operator-sentinel.db'),
        'prefix-lookalike': `${root}-external/backups/operator-sentinel.db`,
        relative: 'data/backups/operator-sentinel.db',
        'run-root': root,
      };
      expect(() => assertTestPath(paths[kind])).toThrow(/Refusing/);
      expect(() => removeTestPath(paths[kind])).toThrow(/Refusing/);
    },
  );

  it('keeps an external backup sentinel intact through real backup creation and deletion', async () => {
    // This models a user's backup directory beside the test database, safely
    // inside this run's temporary root rather than touching real user files.
    const external = createTestDirectory('external-storage-');
    const backups = assertTestPath(join(external, 'backups'));
    mkdirSync(backups);
    const sentinel = assertTestPath(join(backups, 'mail-2000-01-01T00-00-00-000Z.db'));
    writeFileSync(sentinel, 'operator-owned-backup');

    getDb().prepare(`INSERT INTO settings (key, value) VALUES ('storage-isolation', 'stored')`).run();
    const backup = await backupDb();
    expect(listBackups().map((entry) => entry.filename)).toEqual([backup.filename]);
    deleteBackup(backup.filename);

    expect(existsSync(sentinel)).toBe(true);
    expect(readFileSync(sentinel, 'utf8')).toBe('operator-owned-backup');
    expect(readFileSync(assertTestPath(config.dbPath)).byteLength).toBeGreaterThan(0);
  });
});
