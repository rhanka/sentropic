import { describe, expect, it } from 'vitest';
import {
  domainLines, isDomainLabel, isDomainWithin, newDomainLabel, requireDomainName, RESERVED_DOMAIN_ENDINGS,
} from '../src/domains/name.js';

describe('domain names', () => {
  it.each([
    ['WWW.Example.TEST.', 'www.example.test'],
    ['été.example.test', 'xn--t-9fab.example.test'],
    [`${'a'.repeat(63)}.test`, `${'a'.repeat(63)}.test`],
  ])('cleans %s', (given, name) => expect(requireDomainName(given)).toBe(name));

  it.each([
    '', 'test', '.', 'a..test', '.a.test', 'a.test..', 'https://a.test', 'a.test/x', 'a.test:80', '*.a.test', 'u@a.test', 'a b.test',
    'a.test\n', 'ex%41mple.test', 'a_b.test', '-a.test', 'a-.test', '192.0.2.1', '0x7f.1', '[::1]', '::1', 'a.1', 'a.0a',
    `${'a'.repeat(64)}.test`, `${'a.'.repeat(125)}test`, 'a'.repeat(256), null, 7, {},
  ])('refuses %j', (given) => expect(() => requireDomainName(given)).toThrow('invalid_domain'));

  it('finds a name in a list, or below it, but not beside it', () => {
    expect(isDomainWithin('example.test', ['example.test'])).toBe(true);
    expect(isDomainWithin('a.b.example.test', ['example.test'])).toBe(true);
    expect(isDomainWithin('myexample.test', ['example.test'])).toBe(false);
    expect(isDomainWithin('printer.local', RESERVED_DOMAIN_ENDINGS)).toBe(true);
  });

  it('makes a new label each time', () => {
    const labels = Array.from({ length: 50 }, newDomainLabel);
    expect(labels.every(isDomainLabel)).toBe(true);
    expect(new Set(labels).size).toBe(50);
    expect(isDomainLabel('d-short')).toBe(false);
  });

  it('gives the lines of a sub-domain and of a bare domain', () => {
    const input = { label: 'd-x', entryHost: 'pages.test', address: '192.0.2.1', proofPrefix: '_proof' };
    const other = (use: string, name: string) => [
      { use, name, type: 'A', value: '192.0.2.1' }, { use, name: `_proof.${name}`, type: 'TXT', value: 'd-x' },
    ];
    expect(domainLines({ ...input, name: 'example.test' })).toEqual(other('required', 'example.test'));
    const alias = (name: string) => ({ use: 'required', name, type: 'CNAME', value: 'd-x.pages.test' });
    expect(domainLines({ ...input, name: 'docs.example.test' })).toEqual([alias('docs.example.test'), ...other('instead', 'docs.example.test')]);
    expect(domainLines({ ...input, name: 'www.example.test' })).toEqual([alias('www.example.test')]);
    expect(domainLines({ ...input, name: 'www.test' })).toEqual(other('required', 'www.test'));
  });
});
