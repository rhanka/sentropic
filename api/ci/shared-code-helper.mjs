// Use the shared code helper in the compiled programs of an installed image.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const FILES = ['api/dist/index.js', 'api/dist/scripts/cm-account-approve.js', 'apps/auth-idp/dist/index.js'];
const digits = value => `Array.from({ length }, () => ${value}.toString()).join("")`;
const line = value => `\n          numericCode: (length) => ${digits(value)},\n`;
const HELPER = 'process.getBuiltinModule("node:crypto").randomInt(10)';
const BEFORE = line('Math.floor(Math.random() * 10)');
const AFTER = line(HELPER);

const check = (condition, message) => { if (!condition) throw new Error(message); };
const count = (text, part) => text.split(part).length - 1;
// latin1 maps every byte to one character, so the other bytes are kept as they are.
const read = file => readFileSync(file, 'latin1');

const root = process.argv[2];
check(root, 'Usage: shared-code-helper.mjs <workspace>');
const sample = new Function('length', `return ${digits(HELPER)};`)(6);
check(/^[0-9]{6}$/.test(sample), 'The helper does not give six digits');

// Every file is checked before the first one is written.
const programs = FILES.map(name => {
  const file = join(root, name);
  const before = read(file);
  check(count(before, 'numericCode: (') === 1, `${name}: expected one definition`);
  check(count(before, BEFORE) === 1, `${name}: expected one installed statement`);
  check(count(before, HELPER) === 0, `${name}: already changed`);
  return { name, file, before, after: before.replace(BEFORE, () => AFTER) };
});
for (const { name, file, before, after } of programs) {
  writeFileSync(file, after, 'latin1');
  const written = read(file);
  check(count(written, AFTER) === 1 && count(written, BEFORE) === 0, `${name}: statement not replaced`);
  check(written.replace(AFTER, () => BEFORE) === before, `${name}: another byte changed`);
  const syntax = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  check(syntax.status === 0, `${name}: ${syntax.stderr}`);
  console.log(`${name}: one statement replaced`);
}
