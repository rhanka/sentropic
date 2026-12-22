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
    expect(screen('run with KVM_PWD=abc and api_key="x y"; the token is lost')).toEqual({ text: 'run with KVM_PWD=[masked] and api_key=[masked]; the token is lost', masked: 2 });
  });

  it.each(['-----BEGIN RSA PRIVATE KEY-----', '-----BEGIN PRIVATE KEY-----', '-----BEGIN PGP PRIVATE KEY BLOCK-----'])('withholds a turn that holds %s', (header) => {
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

  it('counts the marks that the text already had', () => {
    names('Acme');
    expect(screen('KVM_PWD=[masked] for [masked] and Acme')).toEqual({ text: 'KVM_PWD=[masked] for [masked] and [masked]', masked: 3 });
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
