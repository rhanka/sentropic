import { expect, it } from 'vitest';
import { ClaudeTurns, type TurnEvent } from '../../../src/workstation/conversation/claude-turns.js';
import { createScreen } from '../../../src/memory-host/hook/screen.js';
import { answer, sample, SESSION, temporaryFolder, turnEnd, user } from './fixtures.js';

function open() {
  const turns = new ClaudeTurns(SESSION);
  const read = (text: string) => turns.read({ text, bytes: Buffer.byteLength(text), start: 0, oversized: false });
  read(user('u', 'go', { promptId: 'prompt-1' }));
  return {
    read: (text: string) => read(answer('a', text)),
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
  ['token: "green comet" after', 'token: [masked] after'],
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

it.each(forms.map(([raw, expected], i) => ({ raw: raw!, expected: expected!, i })))(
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
    expect((memory(raw!)?.text ?? '[hidden]') === expected).toBe(true);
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

it('never starts a preview from a sample that already contains a private key', () => {
  const reader = open();
  const value = 'before this -----BEGIN PRIVATE KEY-----\nsynthetic body';
  expect(reader.peek(value).length).toBe(0);
  expect(displayed(reader.read(value))).toBe('[hidden]');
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
