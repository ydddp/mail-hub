import { describe, expect, it } from 'vitest';
import { ApiError, createApiClient } from '../userscript/src/api.js';
import { AssistantSession } from '../userscript/src/session.js';
import type {
  ApiClient,
  CodeResult,
  CreatedInbox,
  ProviderSummary,
  ReportResult,
} from '../userscript/src/api.js';
import { identityId, keyValueSessionStore, memorySessionStore, sessionKey } from '../userscript/src/storage.js';
import { memoryKeyValueStore } from '../userscript/src/gm.js';
import { capsuleFor, stageOf } from '../userscript/src/view.js';

/**
 * Ownership invariants that must hold for the whole lifetime of a session.
 * They are the reason the session freezes values at the moment they are
 * decided instead of re-deriving them when a request is finally sent.
 */

const PROVIDERS: ProviderSummary[] = [
  {
    name: 'mailtm', displayName: 'Mail.tm', enabled: true, autoDispatch: true, tier: 'free',
    features: { pollInbox: true }, rateStatus: { available: true, nextAvailableAt: null, cooldownReason: null },
  },
  {
    name: 'mailgw', displayName: 'Mail.gw', enabled: true, autoDispatch: true, tier: 'free',
    features: { pollInbox: true }, rateStatus: { available: true, nextAvailableAt: null, cooldownReason: null },
  },
];

interface Recorded {
  createBody: Record<string, unknown> | null;
  reportBody: Record<string, unknown> | null;
  reportUrl: string | null;
}

function fakeClient(recorded: Recorded, created: CreatedInbox = {
  id: 'inbox-1', address: 'alpha@mailtm.example', provider: 'mailtm',
  expiresAt: '2026-11-14T00:00:00.000Z', features: { pollInbox: true },
}): ApiClient {
  return {
    listProviders: async () => PROVIDERS,
    listProviderDomains: async () => ({ provider: 'imap', domainMode: 'preselect', domains: [] }),
    createInbox: async (input) => {
      recorded.createBody = { ...input } as Record<string, unknown>;
      return created;
    },
    getInbox: async (id) => ({ id, address: created.address, provider: created.provider, service: 'discord.com', status: 'active', expiresAt: created.expiresAt }),
    findInboxes: async () => [],
    waitForCode: async (): Promise<CodeResult> => ({ codes: [], email: null, messageId: null, receivedAt: null }),
    listMessages: async () => [],
    getMessage: async (inboxId, messageId) => ({
      id: messageId,
      from: 'no-reply@discord.com',
      subject: '验证你的邮箱',
      excerpt: '你的验证码是 482913',
      receivedAt: '2026-11-13T10:00:00.000Z',
      text: '',
      html: '<p>你的验证码是 <b>482913</b></p><img src="https://track.example/pixel.gif">',
    }),
    reportSuccess: async (id, service): Promise<ReportResult> => {
      recorded.reportBody = { id, service };
      recorded.reportUrl = `/api/inbox/${id}/report`;
      return { ok: true };
    },
    reportFailure: async (id, service): Promise<ReportResult> => {
      recorded.reportBody = { id, service, outcome: 'fail' };
      return { ok: true, action: 'fail_recorded' };
    },
    reportDiscard: async (id, service): Promise<ReportResult> => {
      recorded.reportBody = { id, service, outcome: 'discard' };
      recorded.reportUrl = `/api/inbox/${id}/report`;
      return { ok: true, action: 'discarded' };
    },
    closeInbox: async () => ({ ok: true }),
  };
}

function newSession(recorded: Recorded, created?: CreatedInbox) {
  return new AssistantSession({
    client: fakeClient(recorded, created),
    store: memorySessionStore(),
    ownerId: 'owner-a',
    tabId: 'tab-1',
    now: () => 1_700_000_000_000,
  });
}

describe('session service ownership', () => {
  it('keeps reporting against the service it was created for after the page navigates', async () => {
    const recorded: Recorded = { createBody: null, reportBody: null, reportUrl: null };
    const session = newSession(recorded);

    await session.createInbox({ service: 'discord.com', provider: null });
    expect(session.state.inbox?.service).toBe('discord.com');

    // The user followed a "Sign in with Google" jump. Nothing about the inbox
    // or its accounting may follow them there.
    session.notePage({ url: 'https://accounts.google.com/o/oauth2/auth', service: 'google.com' });
    expect(session.state.inbox?.service).toBe('discord.com');

    await session.reportSuccess();
    expect(recorded.reportBody).toEqual({ id: 'inbox-1', service: 'discord.com' });
  });
});

describe('session polling outcomes', () => {

  it('renders a message body as plain text and never returns markup', async () => {
    const recorded: Recorded = { createBody: null, reportBody: null, reportUrl: null };
    const session = newSession(recorded);
    await session.createInbox({ service: 'discord.com', provider: null });

    const detail = await session.fetchMessage('m-1');

    expect(detail.bodyText).toContain('你的验证码是 482913');
    expect(detail.bodyText).not.toContain('<');
    // Tracking pixels must not survive as anything the panel could load.
    expect(detail.bodyText).not.toContain('track.example');
    expect(detail.subject).toBe('验证你的邮箱');
  });
});

describe('restoring a persisted run', () => {
  it('reopens the same inbox after a page navigation instead of offering a new one', async () => {
    const recorded: Recorded = { createBody: null, reportBody: null, reportUrl: null };
    const store = memorySessionStore();
    const before = new AssistantSession({
      client: fakeClient(recorded), store, ownerId: 'owner-a', tabId: null, now: () => 1,
    });
    await before.createInbox({ service: 'discord.com', provider: null });

    let createCalls = 0;
    const after = await AssistantSession.restore({
      client: {
        ...fakeClient(recorded),
        createInbox: async () => { createCalls += 1; throw new Error('must not allocate a second inbox'); },
      },
      store,
      ownerId: 'owner-a',
      tabId: null,
      now: () => 2,
    });

    expect(after?.state.inbox?.address).toBe(before.state.inbox?.address);
    expect(after?.state.inbox?.service).toBe('discord.com');
    expect(after?.state.phase).toBe('polling');
    expect(createCalls).toBe(0);
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const CODE_EXISTS: CodeResult = {
  codes: [{ type: 'numeric', value: '482913' }],
  email: { from: 'no-reply@discord.com', subject: '验证你的邮箱' },
  messageId: 'm-late',
  receivedAt: '2026-11-13T10:00:00.000Z',
};

function counting(recorded: Recorded) {
  const calls = { create: 0, report: 0, close: 0 };
  const base = fakeClient(recorded);
  return {
    calls,
    client: {
      ...base,
      createInbox: async (input: Parameters<typeof base.createInbox>[0]) => {
        calls.create += 1;
        return await base.createInbox(input);
      },
      reportSuccess: async (id: string, service: string) => {
        calls.report += 1;
        return await base.reportSuccess(id, service);
      },
      closeInbox: async (id: string) => {
        calls.close += 1;
        return await base.closeInbox(id);
      },
    } as ApiClient,
  };
}

function sessionWith(client: ApiClient, extra: { store?: ReturnType<typeof memorySessionStore>; ownerId?: string } = {}) {
  return new AssistantSession({
    client,
    store: extra.store ?? memorySessionStore(),
    ownerId: extra.ownerId ?? 'owner-a',
    tabId: 'tab-1',
    now: () => 1_700_000_000_000,
  });
}

describe('no duplicate operations', () => {

  it('does not reopen a closed inbox when a late poll answers', async () => {
    const recorded: Recorded = { createBody: null, reportBody: null, reportUrl: null };
    const pending = deferred<CodeResult>();
    const { client } = counting(recorded);
    const session = sessionWith({ ...client, waitForCode: () => pending.promise });

    await session.createInbox({ service: 'discord.com', provider: null });
    const poll = session.pollOnce(20);
    await session.closeInbox();
    pending.resolve(CODE_EXISTS);

    const result = await poll;
    expect(result.stale).toBe(true);
    expect(session.state.phase).toBe('closed');
    expect(session.state.seenMessageIds).toEqual([]);
  });

  it('reports at most once, including after a refresh', async () => {
    const recorded: Recorded = { createBody: null, reportBody: null, reportUrl: null };
    const { calls, client } = counting(recorded);
    const store = memorySessionStore();
    const session = sessionWith(client, { store });

    await session.createInbox({ service: 'discord.com', provider: null });
    await session.reportSuccess();
    const second = await session.reportSuccess();
    expect(second).toMatchObject({ action: 'already_reported' });

    const afterRefresh = await AssistantSession.restore({ client, store, ownerId: 'owner-a', tabId: 'tab-1', now: () => 2 });
    await afterRefresh!.reportSuccess();
    expect(calls.report).toBe(1);
  });

  it('keeps two connections in separate partitions', async () => {
    const recorded: Recorded = { createBody: null, reportBody: null, reportUrl: null };
    // Mirror production: one GM store, one namespaced key per connection identity.
    const kv = memoryKeyValueStore();
    const storeFor = (apiKey: string) => keyValueSessionStore(
      kv, sessionKey(identityId('https://mail.example.com', apiKey), null),
    );

    const first = new AssistantSession({
      client: counting(recorded).client,
      store: storeFor('key-a'),
      ownerId: identityId('https://mail.example.com', 'key-a'),
      tabId: null,
      now: () => 1,
    });
    await first.createInbox({ service: 'discord.com', provider: null });

    const other = await AssistantSession.restore({
      client: fakeClient(recorded),
      store: storeFor('key-b'),
      ownerId: identityId('https://mail.example.com', 'key-b'),
      tabId: null,
      now: () => 2,
    });

    expect(other).toBeNull();
    // Switching back must still find the first run.
    const back = await AssistantSession.restore({
      client: fakeClient(recorded),
      store: storeFor('key-a'),
      ownerId: identityId('https://mail.example.com', 'key-a'),
      tabId: null,
      now: () => 3,
    });
    expect(back?.state.inbox?.address).toBe(first.state.inbox?.address);
  });
});
