import { describe, expect, it } from 'vitest';
import { resolveService } from '../userscript/src/service.js';

describe('resolveService', () => {
  // The page the user is on when they summon the panel, not any URL the page
  // can navigate to afterwards.
  it.each([
    ['https://accounts.discord.com/register', 'discord.com'],
    ['https://login.example.co.uk', 'example.co.uk'],
  ])('%s → %s', (url, service) => {
    const result = resolveService(url);
    expect(result).toMatchObject({ ok: true, service, source: 'public-suffix' });
  });

  describe('manual mappings', () => {
    it('prefers the more specific mapping when both exist', () => {
      const result = resolveService('https://accounts.discord.com/register', {
        mappings: { 'discord.com': 'discord', 'accounts.discord.com': 'discord-accounts' },
      });
      expect(result).toMatchObject({ ok: true, service: 'discord-accounts' });
    });

    // a.github.io and b.github.io are different registrable domains. A mapping
    // recorded on one must never be applied to the other, or the request would
    // carry the wrong service and hit the wrong dispatch rule.
    it('never leaks a mapping across registrable domains', () => {
      const result = resolveService('https://b.github.io/settings', {
        mappings: { 'a.github.io': 'alpha' },
      });
      expect(result).toMatchObject({ ok: true, service: 'b.github.io', source: 'public-suffix' });
    });
  });

  describe('explicit override', () => {
    it('beats every mapping', () => {
      const result = resolveService('https://accounts.discord.com/register', {
        mappings: { 'discord.com': 'discord' },
        override: 'discord-alt',
      });
      expect(result).toMatchObject({ ok: true, service: 'discord-alt', source: 'manual' });
    });
  });
});
