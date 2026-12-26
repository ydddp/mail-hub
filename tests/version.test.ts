import { describe, expect, it } from 'vitest';
import { app } from './helpers/http.js';
import { extractCodes } from '../src/code-extractor.js';

describe('application version reporting', () => {
  // AI-generated clients copy this response shape; stale keys make them miss a real code.
  it('documents the code fields returned by the extractor', async () => {
    const text = await (await app.request('/v1/llms.txt')).text();
    const section = text.split('### GET /api/inbox/:id/code\n')[1].split('\n### ')[0];
    const sample = JSON.parse(section.split('Response 200:\n')[1].split('\n\n')[0]);
    const actual = extractCodes({ subject: 'Your verification code is 123456', text: '' })[0];
    expect(actual.value).toBe('123456');
    expect(Object.keys(sample.codes[0]).sort()).toEqual(Object.keys(actual).sort());
    expect(sample.codes[0].value).toBe(actual.value);
  });
});
