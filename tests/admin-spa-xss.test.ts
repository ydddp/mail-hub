import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { spaSource } from './helpers/spa-source.js';

const source = spaSource();

function addActivityCalls(): string[][] {
  const calls: string[][] = [];
  const needle = 'addActivity(';
  let start = source.indexOf(needle);

  while (start !== -1) {
    if (!source.slice(Math.max(0, start - 9), start).endsWith('function ')) {
      const args: string[] = [];
      let current = '';
      let depth = 1;
      let quote = '';

      for (let i = start + needle.length; i < source.length; i++) {
        const char = source[i];
        if (quote) {
          current += char;
          if (char === '\\') current += source[++i] ?? '';
          else if (char === quote) quote = '';
          continue;
        }
        if (char === '"' || char === "'" || char === '`') {
          quote = char;
          current += char;
        } else if (char === '(') {
          depth++;
          current += char;
        } else if (char === ')') {
          depth--;
          if (depth === 0) {
            args.push(current.trim());
            break;
          }
          current += char;
        } else if (char === ',' && depth === 1) {
          args.push(current.trim());
          current = '';
        } else {
          current += char;
        }
      }
      calls.push(args);
    }
    start = source.indexOf(needle, start + needle.length);
  }

  return calls;
}

describe('admin SPA HTML injection boundaries', () => {
  // 防止名称中的引号提前闭合 HTML 属性，导致后台执行注入的脚本。
  it('escapes both quote types in attributes and preserves the quoted JS argument', () => {
    // jsArg is private; run the real helpers without loading the browser-only imports.
    const util = readFileSync('src/public/js/core/util.js', 'utf8').replace(/^(?:import|export) .*$/gm, '');
    const label = `"O'Brien" &quot;`;
    const [attr, arg] = runInNewContext(`${util}\n[escAttr(label), jsArg(label)]`, { label });
    const decode = (s: string) => s.replaceAll('&quot;', '"').replaceAll('&#39;', "'").replaceAll('&amp;', '&');
    expect.soft(attr).not.toMatch(/["']/);
    expect.soft(arg).not.toMatch(/["']/);
    expect(decode(attr)).toBe(label);
    expect(JSON.parse(decode(arg))).toBe(label);
  });

  it('does not use the text-only escaper in an HTML attribute interpolation', () => {
    const unsafeAttributes = [
      ...source.matchAll(/\b[\w:-]+\s*=\s*(["'])\$\{esc\(/g),
      ...source.matchAll(/\b[\w:-]+\s*=\s*(["'])[^"']*\1\s*\+\s*esc\(/g),
    ].map(match => source.slice(0, match.index).split('\n').length);

    expect(unsafeAttributes).toEqual([]);
  });

  it('keeps activity text escaped by default and escapes every raw-HTML interpolation', () => {
    const implementation = source.slice(
      source.indexOf('function addActivity('),
      source.indexOf('function renderActivity('),
    );
    const rawCalls = addActivityCalls().filter(args => args[2] === 'true');
    const unsafeRawCalls = rawCalls.filter(args => {
      const text = args[1] || '';
      if (!text.startsWith('`')) return !/^(['"])[^+]*\1$/.test(text);
      return [...text.matchAll(/\$\{([^}]*)\}/g)]
        .some(match => !match[1].trim().startsWith('esc('));
    });

    expect(implementation).not.toMatch(/\b(?:safe|html|rawHtml)\s*:\s*true\b/);
    expect(implementation).not.toMatch(/function addActivity\([^)]*=\s*true/);
    expect(unsafeRawCalls).toEqual([]);
  });
});
