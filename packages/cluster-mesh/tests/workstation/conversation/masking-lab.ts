import { livePrefix } from '../../../src/workstation/conversation/live-text.js';
import { screened } from '../../../src/workstation/conversation/masking.js';

// Reconstructed from the lab's shape descriptions, without reading any session.
const v = 'violetmeadow7', w = 'orchidplum99';
export const shapes = [
  '- name: DB_PASSWORD\n  value: ' + v,
  '"name": "DB_PASSWORD",\n"value": "' + v + '"',
  '{"value":"' + v + '","name":"DB_PASSWORD"}',
  'password: |\n  ' + v, 'password: >-\n  ' + v, 'token: |\n  ' + v, 'token:\n  ' + v,
  'password:\n  ' + v, 'passwords:\n  - ' + v + '\n  - ' + w,
  '--password=\\\n  ' + v, 'export DB_PASSWORD=\\\n  ' + v, 'export API_TOKEN=\\\n  ' + v,
  '"Authorization: Bearer \\\n' + v + '"', '--password ' + v, 'curl -u marie:' + v, 'sshpass -p ' + v,
  ...['"token":\n    "' + v + '"', '"password": {\n "value": "' + v + '"\n}',
    '"tokens": [\n "' + v + '"\n]', '"password": "' + v + '"', '"token": "' + v + '"',
    '"password":\n "' + v + '"'].map(s => '\x60\x60\x60json\n' + s + '\n\x60\x60\x60'),
  ...['password = "', 'token = "', 'token = \x60', 'password: "', "password: '"].map(s => s + v + '\n' + w + s.at(-1)),
  'password = """\n' + v + '\n"""',
  '| user | token |\n| --- | --- |\n| marie | ' + v + ' |',
  '| key | value |\n| --- | --- |\n| password | ' + v + ' |',
  'X-Api-Key:\n  ' + v, 'Authorization: Bearer\n  ' + v, 'Authorization:\n  Bearer ' + v,
  'mot de passe :\n\n\n\n' + v, '?token=\n' + v, 'https://user:' + v + '@host\n/path',
  'https://host/path?\ntoken=' + v, 'user,password\nmarie,' + v, 'Clé API : ' + v, 'Jeton : ' + v,
  "motDePasse: '" + v + "'", 'pass: ' + v, 'curl -H "Authorization: Bearer ' + v + '" url',
];
// No assignment, or a physical newline inside a format that must be one word.
export const uncovered = [
  '## Mot de passe\n' + v, 'le mot de passe est ' + v, 'https://user:' + v + '\n' + w + '@host',
  'https://user:' + v + '\n@host', 'ghp_' + v + '\n' + w,
];

export function cuts(raw: string): number {
  const header = raw.search(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY/i);
  const expected = screened(header < 0 ? raw : raw.slice(0, header));
  let previous = '';
  for (let i = 0; i <= raw.length; i++) {
    const next = livePrefix(raw.slice(0, i), '', '') ?? previous;
    // Previously visible prose can precede a private key discovered later.
    if (!next.startsWith(previous) || !expected.startsWith(next)) {
      throw new Error('unstable preview at cut ' + i);
    }
    previous = next;
  }
  return raw.length + 1;
}

export function randomCuts(seed: number, group: number): number {
  const pick = (list: string[]) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return list[(seed >>> 8) % list.length]!;
  };
  const names = ['token', 'secret', 'password', 'mot de passe', 'api key', 'client_secret', 'access-key'];
  const symbols = [' ', '"', '\\', "'", '\x60', '\n', '\n\n', ':', '=', '=>', ':=', ' \\\n'];
  const parts = [...names, ...symbols, 'Bearer', 'Authorization', 'curl -u ', 'Basic ', 'user:', 'https://',
    '@host', 'violet meadow', 'plain', 'data:im', ' token ', ' |', ' - ', ' : ', ' x ', 'c:\\', '[]', ','];
  const json = ['[', '[link](url)', '[true', '{', '{"p\\u0061ssword":', '"', '"token": ', '[x]'];
  let total = 0;
  for (let n = 0; n < 1000; n++) {
    let raw = group === 1 ? pick(json) : '';
    for (let i = 0; i < 10; i++) raw += pick(group === 2 ? (i % 3 ? symbols : names) : parts);
    if (group === 2) raw += v;
    try { total += cuts(raw); }
    catch (error) { throw new Error('case ' + n, { cause: error }); }
  }
  return total;
}
