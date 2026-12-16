import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseAuthority, REFUSED_AUTHORITY_STATUS } from '../server/authority.ts';

const uuidLabel = '123e4567-e89b-12d3-a456-426614174000';
const host253 = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(61)}`;
const host254 = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(62)}`;

// [headersDistinct.host, normalized hostname or null (refused)]
const cases: [readonly string[] | undefined, string | null][] = [
  [['Example.COM'], 'example.com'],
  [['example.com:443'], 'example.com'],
  [['EXAMPLE.com:443'], 'example.com'],
  [[`${uuidLabel}.Pages.Example.Test`], `${uuidLabel}.pages.example.test`],
  [['localhost'], 'localhost'],
  [[host253], host253],
  [['undefined-host'], 'undefined-host'],
  [undefined, null],
  [[], null],
  [[''], null],
  [['a.com', 'a.com'], null],
  [['a.com', 'b.com'], null],
  [['a.com:80'], null],
  [['a.com:8443'], null],
  [['a.com:0443'], null],
  [['a.com:'], null],
  [['a.com:443:443'], null],
  [['a.com.'], null],
  [['.a.com'], null],
  [['a..com'], null],
  [['a_b.com'], null],
  [['-a.com'], null],
  [['a-.com'], null],
  [['a b.com'], null],
  [['a.com, b.com'], null],
  [['127.0.0.1'], null],
  [['[::1]'], null],
  [['::1'], null],
  [['*'], null],
  [[`${'a'.repeat(63)}.com`], `${'a'.repeat(63)}.com`],
  [[`${'a'.repeat(64)}.com`], null],
  [[host254], null],
  [[':443'], null],
];

test('authority parser refuses absent, repeated and malformed Host (DS-1 to DS-3)', () => {
  for (const [input, expected] of cases) {
    assert.equal(parseAuthority(input), expected, JSON.stringify(input));
  }
  assert.equal(REFUSED_AUTHORITY_STATUS, 421);
});
