// 挂了说明有人在样式里写死了颜色、字号、圆角或字体。
// 值去 src/public/css/tokens.css 里拿；没有合适的就在那里加一个具名的变量。
import { readdirSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { tokenExceptions } from './helpers/spa-token-exceptions.js';

const dir = 'src/public/css';
// 注释和内嵌图片抹成空格，保住行号。
const blank = (s: string) => s.replace(/\/\*[\s\S]*?\*\/|url\("data:[^"]*"\)/g, m => m.replace(/[^\n]/g, ' '));
const decls = readdirSync(dir).filter(f => f.endsWith('.css') && f !== 'tokens.css').flatMap(file => {
  const text = blank(readFileSync(`${dir}/${file}`, 'utf8'));
  return Array.from(text.matchAll(/([\w-]+)\s*:\s*([^;{}]+)(?=[;}])/g), m => {
    const before = text.slice(0, m.index);
    const open = before.lastIndexOf('{');
    const prev = Math.max(before.lastIndexOf('}', open - 1), before.lastIndexOf('{', open - 1));
    const selector = open > prev ? before.slice(prev + 1, open).trim().replace(/\s+/g, ' ') : '';
    return {
      file,
      selector,
      at: `${file}:${before.split('\n').length}`,
      prop: m[1]!,
      value: m[2]!.trim(),
    };
  });
});

const matched = tokenExceptions.map(() => 0);
const scanned = decls.filter(d => {
  const index = tokenExceptions.findIndex(e =>
    e.file === d.file && e.selector === d.selector && e.prop === d.prop && e.value === d.value);
  if (index < 0) return true;
  matched[index]!++;
  return false;
});

/** 圆（50%）、胶囊（999px）和 2px 以内的小倒角是形状，不归圆角档位管。 */
const shapes = /^(50%|999px|9999px|[12]px|0)$/;
const rules: Record<string, { bad: (d: { prop: string; value: string }) => boolean; fix: string }> = {
  颜色: {
    bad: d => /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab|lab|lch)\([^)]*\)/i.test(d.value),
    fix: '改用 tokens.css 里的颜色变量（var(--text) / var(--accent-contrast) 等）',
  },
  字号: {
    // px 只许出现在行高（font 简写斜杠后面）。
    bad: d => /^font(-size)?$/.test(d.prop) && /(^|[\s(,])[\d.]+(px|rem|pt)/.test(d.value.replace(/\/\s*[\d.]+px/, '')),
    fix: '改用 var(--text-sm|base|md|lg|2xl|3xl)',
  },
  圆角: {
    // 由圆角变量算出来的值不算写死。
    bad: d => /radius$/.test(d.prop) && d.value.replace(/calc\(var\(--radius(?:-xs|-sm|-md)?\)[^)]*\)/g, '').split(/[\s/]+/).some(v => /px|rem/.test(v) && !shapes.test(v)),
    fix: '改用 var(--radius) 或 var(--radius-xs|sm|md)',
  },
  字体: {
    bad: d => /^font(-family)?$/.test(d.prop) && /['"]|\b(sans-serif|serif|monospace)\b/.test(d.value),
    fix: '改用 var(--font-sans) 或 var(--font-mono)',
  },
};

// 防止把颜色、字号、圆角或字体写死，导致后台样式无法统一调整。
it.each(Object.keys(rules))('样式里没有写死的%s', kind => {
  const { bad, fix } = rules[kind]!;
  expect(scanned.filter(bad).map(d => `${d.at}  ${d.prop}: ${d.value}  -> ${fix}`)).toEqual([]);
});

// 防止失效或重复命中的例外规则掩盖新增的硬编码样式。
it('例外名单逐条命中且只用一次', () => {
  const problems = tokenExceptions.flatMap((e, i) => {
    if (matched[i] === 1) return [];
    return [`${e.file}  ${e.selector} { ${e.prop}: ${e.value} }  命中 ${matched[i] ?? 0} 次 -> 过期例外删掉，命中多次说明出现重复`];
  });
  expect(problems).toEqual([]);
});
