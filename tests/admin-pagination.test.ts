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

  it('retains the displayed page size and offsets when resizing fails', async () => {
    const ui = paging();
    const fetch = vi.fn(async (page, size) => {
      if (size === 50) throw new Error('offline');
      return { page, total: 130, rows: [page] };
    });
    await ui.paginateRemote('test', fetch, vi.fn(), 'pager');
    await ui._goPage('test', 2);
    await ui._changePageSize(50);
    expect(ui.toast).toHaveBeenCalledWith('offline', 'error');
    await ui._goPage('test', 3);
    expect(fetch).toHaveBeenLastCalledWith(3, 20);
  });

  it('runs both blur and Enter handlers without filtering change by a key', () => {
    const handler = vi.fn();
    const attrs = { 'data-key': 'Enter', 'data-on-change': 'go', 'data-on-keydown': 'go' };
    const el = { getAttribute: (key: keyof typeof attrs) => attrs[key] };
    const run = runInNewContext(source('core/actions') + `\nactions({go: handler}); runAction`, { handler });
    run(el, {}, 'change');
    run(el, { key: 'Escape' }, 'keydown');
    run(el, { key: 'Enter', preventDefault() {} }, 'keydown');
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it('serializes proxy reset after the blur PATCH', async () => {
    const field = { id: 'set-proxy-url', type: 'text', value: 'http://proxy.test', reportValidity: () => true };
    const writes: string[] = [];
    const ui = runInNewContext(source('views/settings') + `\n_savedSettings = { proxy_url: '' }; ({saveSettings, resetProxyUrl})`, {
      _isAdmin: true, t: String, toast: vi.fn(), document: { getElementById: (id: string) => id === field.id ? field : null },
      api: async (_: string, options: {body: string}) => {
        const { settings } = JSON.parse(options.body);
        writes.push(settings.proxy_url);
        return { settings };
      },
    });
    await Promise.all([ui.saveSettings.call(field), ui.resetProxyUrl()]);
    expect(writes).toEqual(['http://proxy.test', '']);
    expect(field.value).toBe('');
  });

  it('does not commit a drag after its row detached during the settle animation', () => {
    const handlers: Record<string, Function> = {};
    const events = { addEventListener(type: string, fn: Function) { handlers[type] = fn; }, removeEventListener() {} };
    const classList = { contains: () => false, add() {}, remove() {} };
    const container = { ...events, dataset: {}, classList, querySelectorAll: () => [row] };
    const row = { ...events, classList, isConnected: true, parentElement: container, style: {}, closest: () => row,
      getBoundingClientRect: () => ({ top: 0, bottom: 20, height: 20 }) };
    const reordered = vi.fn();
    runInNewContext(source('components/sortable') + `\nattachSortable(container, reordered)`, {
      window: events, container, reordered, prefersReducedMotion: () => false, requestAnimationFrame() {}, setTimeout() {},
    });
    const pointer = { button: 0, target: row, pointerId: 1, clientY: 1, preventDefault() {} };
    handlers.pointerdown(pointer);
    handlers.pointerup(pointer);
    row.isConnected = false;
    handlers.transitionend();
    expect(reordered).not.toHaveBeenCalled();
  });

  it('rejects changes to a service rule while its save is in flight', async () => {
    const el = { isConnected: true, inert: false };
    const api = vi.fn(async () => ({}));
    const ui = runInNewContext(source('views/providers') + `
      _svcRule = { el, service: 'A', order: ['fake'], source: 'service', custom: true };
      loadServiceDispatch = async () => {};
      ({ saveServiceDispatch, setServiceDispatchMode })`, { el, api, t: String, toast: vi.fn() });
    const save = ui.saveServiceDispatch();
    const locked = el.inert;
    await ui.setServiceDispatchMode(false);
    await save;
    expect(api).toHaveBeenCalledTimes(1);
    expect(locked).toBe(true);
    expect(el.inert).toBe(false);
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
