import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

function source(path: string) {
  return readFileSync(`src/public/js/${path}.js`, 'utf8').replace(/^(import|export) .*;\r?$/gm, '');
}

function paging() {
  const pager = { innerHTML: '' };
  let size = '20';
  const toast = vi.fn();
  return runInNewContext(source('components/pagination') + `
    ({ paginateRemote, _goPage, _changePageSize, toast })`, {
    document: { getElementById: () => pager }, toast, t: String, on: () => '', NUMBER: {},
    localStorage: { getItem: () => size, setItem: (_: string, value: string) => { size = value; } },
  });
}

describe('admin remote page lifecycle', () => {
  it('drops a late page after a resize and re-fetches page one when its successor was purged', async () => {
    const ui = paging();
    let finish!: (value: unknown) => void;
    const pending = new Promise(resolve => { finish = resolve; });
    let total = 60;
    let delayed = true;
    const render = vi.fn();
    const fetch = vi.fn(async (page, size) => {
      if (page === 2 && delayed) return pending;
      return { page, total, rows: page === 2 ? [] : [size] };
    });
    await ui.paginateRemote('test', fetch, render, 'pager');
    const second = ui._goPage('test', 2);
    await ui._changePageSize(50);
    finish({ page: 2, total: 60, rows: ['stale'] });
    await second;
    expect(render.mock.calls.at(-1)?.[0]).toEqual([50]);
    delayed = false;
    total = 15;
    await ui._goPage('test', 2);
    expect(fetch).toHaveBeenLastCalledWith(1, 50);
    expect(render.mock.calls.at(-1)?.[0]).toEqual([50]);
  });

  it('never installs the dispatch editor for a previous detail into the next one', async () => {
    let el = {};
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const ui = runInNewContext(source('views/providers') + `
      renderServiceDispatch = () => {};
      ({ loadServiceDispatch, name: () => _svcRule.service })`, {
      document: { getElementById: () => el }, esc: String,
      api: async (path: string) => {
        if (path.endsWith('A')) await pending;
        return { providers: [{ name: 'fake' }], rules: [], candidates: [], rule: {} };
      },
    });
    const a = ui.loadServiceDispatch('A');
    await Promise.resolve();
    el = {};
    await ui.loadServiceDispatch('B');
    release();
    await a;
    expect(ui.name()).toBe('B');
  });
});
