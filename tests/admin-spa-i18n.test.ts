import { readFileSync } from 'fs';
import { resolve } from 'path';
import { describe, expect, it } from 'vitest';
import { spaFiles } from './helpers/spa-source.js';

// Text written straight into markup or a template stays in one language: the
// Chinese UI showed "No rules" and "Cumulative: … created", the English one
// showed 地址 and 封禁时间. Everything a reader sees goes through t() or data-i18n.
const read = (path: string) => readFileSync(resolve(process.cwd(), 'src/public', path), 'utf8');
describe('admin SPA text', () => {

  // An empty list is the shared empty state, which also hides the header.
  it('shows empty lists with the shared empty state, not a hand-made row', () => {
    const offenders = spaFiles().filter(p => p.endsWith('.js') || p.endsWith('.html'))
      .filter(path => /empty-row/.test(read(path)));
    expect(offenders).toEqual([]);
  });
});
