import { chmodSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createScreen, createServiceScreen, MASKED_NAMES_FILE } from '../../../src/memory-host/hook/screen.js';
import { createWorkstation, putPrivate, type Workstation } from './support.js';

const FAKE_TOKEN = `ghp_${'A'.repeat(36)}`;
let station: Workstation;
beforeEach(() => { station = createWorkstation(); });
afterEach(() => station.remove());
const names = (text: string): void => putPrivate(join(station.stateDir, MASKED_NAMES_FILE), text);
const screen = (text: string) => createScreen(station.stateDir)(text);

describe('screen', () => {
  it('masks every secret of a known format', () => {
    const out = screen(`one ${FAKE_TOKEN} two ${FAKE_TOKEN}`);
    expect(out).toEqual({ text: 'one [masked] two [masked]', masked: 2 });
  });

  it('masks a value given to a name of a password, whatever its length', () => {
    expect(screen('run with token=abc and api_key="x y"; the token is lost')).toEqual({ text: 'run with token=[masked] and api_key=[masked]; the token is lost', masked: 2 });
  });

  it.each(['-----BEGIN RSA PRIVATE KEY-----', '-----begin rsa private key-----', '-----BEGIN PRIVATE KEY-----', '-----BEGIN PGP PRIVATE KEY BLOCK-----'])('withholds a turn that holds %s', (header) => {
    expect(screen(`here it is\n${header}\nMIIE\n`)).toBeUndefined();
  });

  it('masks the names of the private list in any case, spelling or accent', () => {
    names('# clients\nAcme Corp\nHélios\n\n');
    expect(screen('acme-corp, ACME_CORP, AcmeCorp and helios; HÉLIOS2, HeliosPortal.'))
      .toEqual({ text: '[masked], [masked], [masked] and [masked]; [masked]2, [masked]Portal.', masked: 6 });
  });

  it.each([
    ['password: hunter2', 'password: [masked]'], ['db_password=abc', 'db_password=[masked]'], ['{"token": "x y", "a": 1}', '{"token": [masked], "a": 1}'],
    ['{\\"password\\": \\"a b\\"}', '{\\"password\\": [masked]}'], ['**Password:** hunter2', '**Password:** [masked]'], ['mot de passe : été', 'mot de passe : [masked]'],
    ['-H "Authorization: Bearer ab.c"', '-H "Authorization: Bearer [masked]"'], ['bearer abcdefgh1234', 'bearer [masked]'],
    ['https://user:pass@host/x', 'https://user:[masked]@host/x'], ['ssh user:p@ss@host', 'ssh user:[masked]@host'], ['redis://:pw@h:6379', 'redis://:[masked]@h:6379'],
    // The whole password, whatever it holds.
    ['https://user:p@ss@w@rd@extra@host/', 'https://user:[masked]@host/'], ['https://u:p/w@h/x', 'https://u:[masked]@h/x'], [`u:${'x@'.repeat(400)}host`, 'u:[masked]@host'],
    [`${'u'.repeat(200)}:${'x'.repeat(400)}@host`, `${'u'.repeat(200)}:[masked]@host`],
    ['password: correct horse battery\nnext', 'password: [masked]\nnext'], ['mot de passe :\nhunter2 x\nnext', 'mot de passe :\n[masked]\nnext'], ['DB_PASS=a b', 'DB_PASS=[masked]'],
    ['password: "a b" c', 'password: [masked]'], ['{"password": "a b", "c": 1}', '{"password": [masked], "c": 1}'],
    ['Authorization: abcdef123456', 'Authorization: [masked]'], ['Authorization: Custom ab cd', 'Authorization: [masked]'],
    [`bearer ${'a'.repeat(300)}1`, 'bearer [masked]'], ['bearer a#b1', 'bearer [masked]'],
    ['aws_secret_access_key=abc', 'aws_secret_access_key=[masked]'], ['secret_access_key: v', 'secret_access_key: [masked]'], ['secret_key=v', 'secret_key=[masked]'],
  ])('masks the value in %s, and changes nothing the second time', (text, expected) => {
    expect(screen(text)).toEqual({ text: expected, masked: 1 });
    expect(screen(expected)).toEqual({ text: expected, masked: 1 });
  });

  it.each(['the token is lost', 'bearer authentication works', 'https://host:8080/a@b', 'git@github.com:org/repo', 'Token::new()', 'password:'])('leaves %s', (text) => {
    expect(screen(text)).toEqual({ text, masked: 0 });
  });

  it('masks a name whatever joins its words', () => {
    names('Acme Corp\nSent.tech');
    expect(screen('Acme.Corp Acme/Corp Acme·Corp sent tech')).toMatchObject({ masked: 4 });
  });

  it('refuses a list of names too long for the time of a hook, and scans the start of a huge text', () => {
    names('Acme Corp\n'.repeat(1_000));
    expect(() => screen('x')).toThrow();
    names('Acme');
    const out = screen(`${'word '.repeat(1_000_000)}Acme`)!;
    expect(out.text.endsWith('[cut]')).toBe(true);
    expect(screen(`${'x '.repeat(200_000)}-----BEGIN PRIVATE KEY-----`)).toBeUndefined();
  });

  it('never cuts a run without spaces, whose first part would escape the rules', () => {
    const key = `AKIA${'B'.repeat(16)}`;
    for (const at of [49_152, 98_304]) {
      const run = 'x+/'.repeat(40_000);
      expect(screen(`Look: ${run.slice(0, at - 14)}/${key}/${run}`)).toEqual({ text: 'Look: [cut]', masked: 0 });
    }
  });

  it.each(['a:b@', ':@', '://a:', 'password:"', 'token:\\"', 'password:\n\n', 'authorization: ', 'bearer a', '"\\'])('scans a full text of %j in a small part of the time of a hook', (part) => {
    const text = part.repeat(100_000).slice(0, 98_304);
    const from = performance.now();
    screen(text);
    expect(performance.now() - from).toBeLessThan(500);
  });

  it('counts the marks that the text already had', () => {
    names('Acme');
    expect(screen('token=[masked] for [masked] and Acme')).toEqual({ text: 'token=[masked] for [masked] and [masked]', masked: 3 });
  });

  it('does not touch a word that only contains a name', () => {
    names('Total');
    expect(screen('totalement subtotal')).toEqual({ text: 'totalement subtotal', masked: 0 });
  });

  it('leaves a text without a match as the service stores it', () => {
    names('Acme');
    const text = 'e\u0301te\u0301 — déjà vu';
    expect(screen(text)?.text).toBe(text.normalize('NFC'));
  });

  it('refuses to work with a list that is not private', () => {
    names('Acme');
    chmodSync(join(station.stateDir, MASKED_NAMES_FILE), 0o644);
    expect(() => screen('Acme')).toThrow();
  });

  it('refuses a list behind a symbolic link', () => {
    putPrivate(join(station.home, 'elsewhere'), 'Acme');
    symlinkSync(join(station.home, 'elsewhere'), join(station.stateDir, MASKED_NAMES_FILE));
    expect(() => screen('Acme')).toThrow();
  });

  it('gives the service a second screen, which refuses what it cannot check', () => {
    const second = createServiceScreen(station.stateDir);
    names('Acme');
    expect([second('Acme'), second('Hello'), second('-----BEGIN PRIVATE KEY-----')]).toEqual(['[masked]', 'Hello', null]);
    chmodSync(join(station.stateDir, MASKED_NAMES_FILE), 0o640);
    expect(second('Hello')).toBeNull();
  });

  it('cuts a long text on a character, after masking', () => {
    const out = screen(`${'é'.repeat(40_000)} ${FAKE_TOKEN}`)!;
    expect(Buffer.byteLength(out.text)).toBeLessThanOrEqual(65_536);
    expect(out.text.endsWith('é [cut]')).toBe(true);
    expect(out.masked).toBe(1);
  });
});
