import { readFileSync, readdirSync } from 'node:fs';
import { expect, it } from 'vitest';
import { readExchange } from '../src/exchange/index.js';

const dir = new URL('./fixtures/exchange/', import.meta.url);
const source = (name: string) => readFileSync(new URL(name, dir), 'utf8');
const files = readdirSync(dir);

const refusal = [
  ['unknown-field', 24, 'threads[0].messages[0].role'],
  ['unknown-version', 4, 'format'], ['not-comments', 4, 'format'],
  ['not-allowed', 27, 'threads[0].messages[0].text'], ['not-allowed', 23, 'threads[0].messages[0].name'],
  ['not-allowed', 27, 'threads[0].messages[0].text'], ['duplicate', 28, 'threads[0].messages[0].text'],
  ['duplicate', 28, 'threads[0].messages[1].id'], ['invalid', 23, 'threads[0].messages[0].name'],
  ['invalid', 22, 'threads[0].messages[0].key'], ['duplicate', 30, 'threads[0].messages[0].choice[1].id'],
  ['invalid', 22, 'threads[0].messages[0].text'],
] as const;
it.each(files.filter(name => name.startsWith('refused-')))('reads the expected diagnostic for %s', name => {
  const [code, line, path] = refusal[Number(name.split('-')[1]) - 1];
  expect(() => readExchange(source(name))).toThrow(expect.objectContaining({ code, line, path }));
});
