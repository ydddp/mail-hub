import { readFileSync } from 'fs';
import { resolve } from 'path';
import { runInNewContext } from 'vm';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';
import { spaFiles } from './helpers/spa-source.js';

// Text written straight into markup or a template stays in one language: the
// Chinese UI showed "No rules" and "Cumulative: … created", the English one
// showed 地址 and 封禁时间. Everything a reader sees goes through t() or data-i18n.
const read = (path: string) => readFileSync(resolve(process.cwd(), 'src/public', path), 'utf8');
const scripts = spaFiles().filter(p => p.endsWith('.js') && !p.endsWith('core/i18n.js'));
const CJK = /[一-鿿]/;

/** Visible text in a script: text nodes of markup in string and template literals. */
function templateTexts(path: string): { line: number; text: string }[] {
  const code = read(path);
  const file = ts.createSourceFile(path, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const out: { line: number; text: string }[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) {
      if (/[<>]/.test(n.text)) {
        for (const m of n.text.matchAll(/>([^<>]+)</g)) {
          const text = m[1].trim();
          if (text) out.push({ line: file.getLineAndCharacterOfPosition(n.getStart()).line + 1, text });
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(file);
  return out;
}

describe('admin SPA text', () => {

  // An empty list is the shared empty state, which also hides the header.
  it('shows empty lists with the shared empty state, not a hand-made row', () => {
    const offenders = spaFiles().filter(p => p.endsWith('.js') || p.endsWith('.html'))
      .filter(path => /empty-row/.test(read(path)));
    expect(offenders).toEqual([]);
  });
});
