import { allRows, getDb } from './db.js';

const groups = {
  region: 'north south east west central global pacific atlantic europe asia america apac coastal alpine',
  city: 'london tokyo berlin seattle boston sydney paris toronto chicago austin osaka milan denver madrid oslo kyoto',
  department: 'sales finance design studio research marketing support operations product engineering creative partners accounts office media retail service',
  team: 'team work staff members group network connect hub space community workspace',
  project: 'atlas nova summit horizon harbor bridge orbit lunar echo pulse spark prism beacon pioneer compass meadow',
  nature: 'river pine spring forest ocean stone willow maple cedar birch cloud brook valley field ridge sunrise',
  use: 'digital projects portal events labs training news logistics delivery archive publishing',
};
const builtins = new Map(Object.entries(groups).flatMap(([group, text]) => text.split(' ').map(word => [word, group] as const)));
export const validLabel = (value: unknown): value is string => typeof value === 'string'
  && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(value) && !value.startsWith('xn--');

export function words() {
  const custom = allRows<{ word: string; enabled: number }>(getDb(), 'SELECT word, enabled FROM smtp_words ORDER BY word');
  const result = new Map([...builtins].map(([word, group]) => [word, { word, group, enabled: true }]));
  for (const { word, enabled } of custom) result.set(word, { word, group: builtins.get(word) ?? 'custom', enabled: Boolean(enabled) });
  return [...result.values()];
}

export function updateWords(input: { add?: unknown; word?: unknown; enabled?: unknown; remove?: unknown }) {
  if (!input || typeof input !== 'object') return false;
  const db = getDb();
  if (Array.isArray(input.add) && input.add.length && input.add.length <= 500) {
    const add = new Set(input.add.map(w => typeof w === 'string' ? w.trim().toLowerCase() : ''));
    if ([...add].some(w => !validLabel(w)) || new Set([...words().map(w => w.word), ...add]).size > 5000) return false;
    const insert = db.prepare('INSERT OR IGNORE INTO smtp_words VALUES (?,1)');
    db.transaction(() => { for (const word of add) if (!builtins.has(word)) insert.run(word); })();
    return true;
  }
  if (validLabel(input.remove) && !builtins.has(input.remove)) {
    return db.prepare('DELETE FROM smtp_words WHERE word=?').run(input.remove).changes === 1;
  }
  if (validLabel(input.word) && typeof input.enabled === 'boolean' && words().some(w => w.word === input.word)) {
    db.prepare('INSERT OR REPLACE INTO smtp_words VALUES (?,?)').run(input.word, Number(input.enabled));
    return true;
  }
  return false;
}

function shuffle(values: string[]) {
  for (let i = values.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [values[i], values[j]] = [values[j], values[i]];
  }
  return values;
}

// Custom entries are complete labels, never blindly spliced into compound names.
export function dictionaryLabels(list = words()) {
  const active = list.filter(w => w.enabled);
  const singles = shuffle(active.map(w => w.word));
  const pairs: string[] = [];
  const endings = active.filter(w => ['department', 'team'].includes(w.group));
  for (const { word, group } of active) {
    if (!['region', 'city', 'project'].includes(group)) continue;
    for (const suffix of endings) {
      if (group !== 'city' || ['office', 'studio', 'team', 'group'].includes(suffix.word)) pairs.push(`${word}-${suffix.word}`);
    }
  }
  shuffle(pairs);
  const result: string[] = [];
  while (singles.length && pairs.length) result.push(singles.pop()!, pairs.pop()!);
  return result.concat(singles, pairs);
}
