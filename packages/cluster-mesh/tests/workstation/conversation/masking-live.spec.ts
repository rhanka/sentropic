import { expect, it } from 'vitest';
import { ClaudeTurns, type TurnEvent } from '../../../src/workstation/conversation/claude-turns.js';
import { createScreen } from '../../../src/memory-host/hook/screen.js';
import { ordinary, reviewForms } from './masking-examples.js';
import { cuts, randomCuts, shapes, uncovered } from './masking-lab.js';
import { livePrefix } from '../../../src/workstation/conversation/live-text.js';
import { screened } from '../../../src/workstation/conversation/masking.js';
import { answer, sample, SESSION, temporaryFolder, turnEnd, user } from './fixtures.js';

function open() {
  const turns = new ClaudeTurns(SESSION);
  const read = (text: string) => turns.read({ text, bytes: Buffer.byteLength(text), start: 0, oversized: false });
  read(user('u', 'go', { promptId: 'prompt-1' }));
  return {
    read: (text: string) => read(answer('a', text)),
    blocks: (parts: string[]) => read(answer('a', '', null, { message: { role: 'assistant',
      content: parts.map(text => ({ type: 'text', text })) } })),
    peek: (text: string, end = false) => turns.preview(sample(text, end ? { end } : {})),
    close: () => read(turnEnd('e')),
  };
}

function displayed(events: TurnEvent[]) {
  expect(events.every(event => event.kind === 'content_delta')).toBe(true);
  return events.map(event => event.kind === 'content_delta' ? event.data.delta : '').join('');
}

// Non-credentials. Invalid alphabets, lengths or encodings for real issuers.
const forms = [
  ['password: violet meadow 🎈 here\nnext', 'password: [masked]\nnext'],
  ['mot de passe :\n\nwalk the moon', 'mot de passe :\n\n[masked]'],
  ['DB_PWD="a b" c', 'DB_PWD=[masked]'],
  ['token: "green comet" after', 'token: [masked]'],
  ['api key = `yellow moon`', 'api key = [masked]'],
  ['Private key = "violet meadow"', 'Private key = [masked]'],
  ['mot_de passe = violet meadow', 'mot_de passe = [masked]'],
  ['**Password:** violet moon', '**Password:** [masked]'],
  ['passphrase: "violet moon"', 'passphrase: [masked]'],
  ['db_pass=🌻 violet', 'db_pass=[masked]'],
  ['passwd=violet moon', 'passwd=[masked]'],
  ['mdp: violet moon', 'mdp: [masked]'],
  ['access-key: violet', 'access-key: [masked]'],
  ['authorization=negotiate mist', 'authorization=negotiate [masked]'],
  ['authorization: apikey blue', 'authorization: apikey [masked]'],
  ['authorization: token blue', 'authorization: token [masked]'],
  ['bearer:violet7', 'bearer:[masked]'],
  ['"p\\u0061ssword: violet moon"', '"password: [masked]"'],
  ['redis://:rose@host:6379', 'redis://:[masked]@host:6379'],
  ['secret_key=blue', 'secret_key=[masked]'],
  ['Authorization: Custom pink star', 'Authorization: [masked]'],
  ['Authorization: Bearer purple', 'Authorization: Bearer [masked]'],
  ['Authorization: Basic purple', 'Authorization: Basic [masked]'],
  ['Bearer meadow7', 'Bearer [masked]'],
  ['bearer ' + 'v'.repeat(32), 'bearer [masked]'],
  ['https://user:p@ss/and@host.invalid', 'https://user:[masked]@host.invalid'],
  ['user:moon@sea@host.invalid', 'user:[masked]@host.invalid'],
  ['client_secret\n =\n' + 'x'.repeat(15), '[masked]'],
  ['api_secret=violet', 'api_secret=[masked]'],
  ['auth_token=violet', 'auth_token=[masked]'],
  ['access_token=violet', 'access_token=[masked]'],
  ['db_password=violet', 'db_password=[masked]'],
  ['database_password=violet', 'database_password=[masked]'],
  ['client_secret=violet', 'client_secret=[masked]'],
  ['private_key=violet', 'private_key=[masked]'],
  ['API-key = "two words"', 'API-key = [masked]'],
  ['passwords := violet meadow', 'passwords := [masked]'],
  ['mots-de-passe = violet', 'mots-de-passe = [masked]'],
  ['{"token":"space comet"}', '{"token":"[masked]"}'],
  ['{"password":["violet","meadow"]}', '{"password":"[masked]"}'],
  ['{"to\\u006ben":"plum orchid"}', '{"token":"[masked]"}'],
  ...['o', 'u', 's', 'r'].map(c => ['gh' + c + '_' + '_'.repeat(20), '[masked]']),
  ...['a', 'p', 'r', 's'].map(c => ['xox' + c + '-' + '-'.repeat(10) + 'z', '[masked]']),
  ...['test-', 'live-', 'proj-', 'ant-'].map(c => ['sk-' + c + '_'.repeat(20), '[masked]']),
  ['AKIA' + '0'.repeat(16), '[masked]'],
  ['ASIA' + '0'.repeat(16), '[masked]'],
  ['ghp_' + '_'.repeat(20), '[masked]'],
  ['github_pat_' + '_'.repeat(20), '[masked]'],
  ['sk-' + '_'.repeat(20), '[masked]'],
  ['xoxb-' + 'z'.repeat(10), '[masked]'],
  ['eyJ__________.eyJ__________.__________', '[masked]'],
  ['-----begin pgp private key block-----\npretend body\nend', '[hidden]'],
  ['-----BEGIN PRIVATE KEY-----\npretend body', '[hidden]'],
  ['-----BEGIN OPENSSH PRIVATE KEY', '[hidden]'],
];

it.each([...forms, ...reviewForms, ...ordinary.map(raw => [raw, raw])].map(([raw, expected], i) => ({ raw: raw!, expected: expected!, i })))(
  'releases only a prefix of the expected display at every cut of form $i', ({ raw, expected }) => {
    const growing = open();
    let sent = '';
    for (let cut = 0; cut <= raw.length; cut++) {
      const prefix = raw.slice(0, cut);
      const reader = open();
      const first = displayed(reader.peek(prefix));
      expect(expected.startsWith(first), 'first cut ' + cut).toBe(true);
      const live = first + displayed(reader.peek(raw, true));
      expect(live === expected, 'live cut ' + cut).toBe(true);
      expect(displayed(reader.read(raw))).toBe('');
      expect(reader.close().map(e => e.kind)).toEqual(['done']);
      const race = open();
      const mixed = displayed(race.peek(prefix)) + displayed(race.read(raw));
      expect(mixed === expected, 'file cut ' + cut).toBe(true);
      sent += displayed(growing.peek(prefix));
      expect(expected.startsWith(sent), 'cumulative cut ' + cut).toBe(true);
    }
    expect(sent + displayed(growing.read(raw)) === expected).toBe(true);
    expect(displayed(open().read(raw)) === expected).toBe(true);
  });

it('shares the memory hook rules for each plain-text form with no private list', () => {
  const memory = createScreen(temporaryFolder());
  for (const [raw, expected] of forms) {
    if (raw!.startsWith('{') || raw!.startsWith('"')) continue;
    const hookExpected = raw === 'token: "green comet" after' ? 'token: [masked] after' : expected;
    expect((memory(raw!)?.text ?? '[hidden]') === hookExpected).toBe(true);
  }
});

it('keeps harmless live words and holds a long value through wire cuts', () => {
  const reader = open();
  const before = 'hello 🌻 ';
  const value = before + 'password: ' + 'violet '.repeat(7000) + '\nnext';
  const head = displayed(reader.peek(value.slice(0, 32000)));
  expect(head.startsWith(before)).toBe(true);
  const rest = displayed(reader.peek(value, true)) + displayed(reader.read(value));
  expect(head + rest === before + 'password: [masked]\nnext').toBe(true);
});

it('adds scoped credential forms to the hook while keeping its own assignment and code policy', () => {
  const memory = createScreen(temporaryFolder());
  for (const raw of ['curl -u user:violet', 'Basic YWJjZA==', 'redis-cli -a violet', 'Cookie: sid=violet',
    'machine demo.invalid login user password violet', 'glpat-' + '9x8y'.repeat(8)]) {
    expect(memory(raw)?.text).toBe(screened(raw));
    expect(memory(raw)?.masked).toBe(1);
  }
  expect(memory('token=blue next')?.text).toBe('token=[masked] next');
  expect(memory('const token = getKey();')?.text).toBe('const token = [masked]');
});

it('streams ordinary lines after a comparison, a backslash and the word secret', () => {
  const raw = 'if (a < b) return true;\nRead C:\\work\\src and keep the secret local.\nNext step ';
  expect(livePrefix(raw, '', '')).toBe(raw);
});

it('never starts a preview from a sample that already contains a private key', () => {
  const reader = open();
  const value = 'before this -----BEGIN PRIVATE KEY-----\nsynthetic body';
  expect(reader.peek(value).length).toBe(0);
  expect(displayed(reader.read(value))).toBe('[hidden]');
});

it.each(['password: violet meadow', 'token=violet meadow', 'curl -u admin:violet url',
  '{"p\\u0061ssword":"violet meadow"}', 'https://user:violet@host', 'glpat-' + 'x'.repeat(16)])(
  'screens a message split at every block boundary, case %#', raw => {
    const expected = screened(raw);
    expect(expected).toContain('[masked]');
    for (let i = 0; i <= raw.length; i++) {
      const reader = open();
      const parts = [raw.slice(0, i), raw.slice(i)];
      const sent = displayed(reader.peek(parts[0]!));
      expect(sent + displayed(reader.blocks(parts))).toBe(expected);
    }
  });

it('keeps the preview stable through the lab cuts and through continuations followed by other assignments', () => {
  for (const raw of ['"p\\u0061ssword: violet moon"\nplain', 'x mot de passe=>\n\\access-key\n\nvalue',
    'x \\"private_key:\n\n"db_passclient_secret\n', 'client_secret\n =\nvalue',
    'a\npassword: |\n  lilac\n  moon\nnext token: mist\nnext line',
    'task\nsecret: "one\nsecond moon\nthree"\nback to work ',
    'a\ntoken: \\\n  lilac moon\nback to work ', 'curl -u admin:mist url\nback to work ']) {
    const expected = screened(raw);
    let previous = '';
    for (let i = 0; i <= raw.length; i++) {
      const sample = livePrefix(raw.slice(0, i), '', '') ?? previous;
      expect(sample.startsWith(previous) && expected.startsWith(sample), 'cut ' + i).toBe(true);
      previous = sample;
    }
    if (raw.endsWith('back to work ')) expect(previous).toBe(expected);
  }
});

const openings = ['Ordinary prose', '[the docs](https://docs.invalid/page)', '- [x] Find the files',
  '\x60\x60\x60ts\nconst row = { a: 1 };\n\x60\x60\x60', 'The token count stays low', 'Un mot de passe est requis',
  'printf "%s\\n" "$HOME"', 'One paragraph about public keys'];

it('replays the 48 lab shapes and the original forms in five positions', () => {
  expect(shapes.length + uncovered.length).toBe(48);
  for (const raw of shapes) {
    const safe = screened(raw);
    expect(safe, 'shape ' + shapes.indexOf(raw)).toContain('[masked]');
    expect(safe).not.toMatch(/violetmeadow7|orchidplum99/);
  }
  let count = 0;
  for (const raw of [...shapes, ...uncovered, ...forms.map(pair => pair[0]!)]) {
    for (const sample of [raw, 'start ' + raw, raw + '\nnext', 'intro\n' + raw + '\nnext', 'words ' + raw + ' tail']) {
      count += cuts(sample);
    }
  }
  console.info({ placements: count });
});

it('replays every pair of the original credential forms', () => {
  let count = 0;
  for (const [first] of forms) for (const [second] of forms) {
    count += cuts(first + '\n' + second);
  }
  console.info({ pairs: count });
});

const batches = process.env.MASKING_REPLAY === 'full' ? 180 : 3;
it.each(Array.from({ length: batches }, (_, i) => i))('checks 1,000 random live cuts, batch %i', i => {
  const count = randomCuts(7391 + i, i % 3);
  if (batches > 3) console.info('random-cuts', count);
  expect(count).toBeGreaterThan(1000);
});
it.each(openings)('streams synthetic eight-second answer %# without a pause over a second', opening => {
  const reader = open();
  const newline = opening.startsWith('One paragraph') ? ' ' : '\n';
  const value = (opening + newline + ('Read src/example.ts and show the change in tests. Then check the next file.' + newline).repeat(25)).slice(0, 1600);
  let live = '', last = 0, longest = 0;
  for (let ms = 200; ms < 8000; ms += 200) {
    const delta = displayed(reader.peek(value.slice(0, ms / 5)));
    if (/\S/.test(delta)) {
      longest = Math.max(longest, ms - last);
      last = ms;
    }
    live += delta;
  }
  longest = Math.max(longest, 8000 - last);
  console.info({ answer: openings.indexOf(opening), units: live.length, longest });
  expect(live.length).toBeGreaterThanOrEqual(value.length * 0.9);
  expect(longest).toBeLessThanOrEqual(1000);
  expect(live + displayed(reader.read(value))).toBe(value);
});

it('screens before taking even the first of several wire pieces or comparing the saved prefix', () => {
  const before = 'a '.repeat(3495);
  const after = ' 🌿'.repeat(1800);
  const value = before + 'user:blue@moon@host' + after;
  const expected = before + 'user:[masked]@host' + after;
  const reader = open();
  let live = '';
  for (let i = 0; i < 3; i++) live += displayed(reader.peek(value, true));
  expect(live === expected).toBe(true);
  expect(displayed(reader.read(value))).toBe('');
});
