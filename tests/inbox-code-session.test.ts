import { readFileSync } from 'fs';
import { resolve } from 'path';
import { runInNewContext } from 'vm';
import { describe, expect, it } from 'vitest';

function session() {
  const source = readFileSync(resolve('src/public/js/core/code-session.js'), 'utf8').replace(/^export .*;\r?$/gm, '');
  return runInNewContext(source + '\ncreateCodeSession();');
}

describe('code retrieval page session', () => {

  it.each(['logout', 'identity change'])('rejects late results after %s and retains no old IDs', () => {
    const state = session(); const ticket = state.capture('a');
    state.remember(ticket, 'old');
    state.clear();
    expect(state.current(ticket)).toBe(false);
    expect(state.remember(ticket, 'late')).toBe(false);
    expect([...state.ids('a')]).toEqual([]);
  });
});

// Execute the real handler with a minimal view surface: request semantics and
// delayed identity changes are user-visible contracts, independent of markup.
function retrieval(api: (path: string) => Promise<unknown>) {
  const strip = (source: string) => source.replace(/^import .*;\r?\n/gm, '').replace(/^export .*;\r?$/gm, '');
  const state = strip(readFileSync(resolve('src/public/js/core/code-session.js'), 'utf8'));
  const source = strip(readFileSync(resolve('src/public/js/views/inboxes.js'), 'utf8'));
  const area = { innerHTML: '', querySelector: () => null };
  const context = { api, document: { getElementById: () => area }, t: (key: string) => key,
    on: () => '', esc: String, EL: {}, mailTime: () => ({ text: '', title: '' }),
    addActivity: () => {}, inboxStatusBadge: () => '', iconBtn: () => '', syncScopeIndicator: () => {}, compareMailReceived: () => 0, console };
  const result = runInNewContext(state + '\n' + source + `
    enterInboxDetail = async () => {}; fadeOutDetail = async () => {};
    deferredLoading = () => () => {}; mailTimeLabel = () => '';
    _allInboxes = [{id:'a',provider:'outlook',address:'a@example.test'}, {id:'b',provider:'outlook',address:'b@example.test'}];
    ({ getCode, viewInbox, clearCodeSession, codeSession, area: document.getElementById('area') });`, context);
  return result;
}

describe('code retrieval actions', () => {

  it('does not render or remember a late code after logout or identity change', async () => {
    let release: (value: unknown) => void = () => {};
    const ui = retrieval(() => new Promise(resolve => { release = resolve; }));
    const pending = ui.getCode('a');
    await new Promise(resolve => setTimeout(resolve, 0));
    ui.clearCodeSession();
    release({ messageId:'late', codes:[{type:'numeric',value:'654321',confidence:1,context:''}] });
    await pending;
    expect(ui.area.innerHTML).toBe('');
    expect([...ui.codeSession.ids('a')]).toEqual([]);
  });

  it('loads fresh inbox metadata after an identity change', async () => {
    const requests: string[] = [];
    const ui = retrieval(async path => {
      requests.push(path);
      return path === '/inbox/a' ? { provider:'outlook', address:'new-owner@example.test' }
        : { messageId:'new', codes:[{type:'numeric',value:'123456',confidence:1,context:''}] };
    });
    ui.clearCodeSession();
    await ui.getCode('a');
    expect(requests[0]).toBe('/inbox/a');
    expect(ui.area.innerHTML).toContain('new-owner@example.test');
    expect(ui.area.innerHTML).not.toContain('a@example.test');
  });

  it('does not let a late code overwrite a newly opened inbox message view', async () => {
    let release: (value: unknown) => void = () => {};
    const ui = retrieval(async path => path.endsWith('/messages') ? { messages:[], address:'b@example.test' }
      : new Promise(resolve => { release = resolve; }));
    const pending = ui.getCode('a');
    await new Promise(resolve => setTimeout(resolve, 0));
    await ui.viewInbox('b');
    const opened = ui.area.innerHTML;
    release({ messageId:'late', codes:[{type:'numeric',value:'654321',confidence:1,context:''}] });
    await pending;
    expect(ui.area.innerHTML).toBe(opened);
    expect([...ui.codeSession.ids('a')]).toEqual([]);
  });
});
