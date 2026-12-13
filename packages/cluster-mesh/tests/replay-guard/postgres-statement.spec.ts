// Unit regressions for the PostgreSQL lexical scanner behind transactional
// sessions: placeholders, terminators and transaction-control keywords stay
// inert inside quoted comments, string literals, quoted identifiers,
// dollar-quoted bodies and escape strings, while the same constructs remain
// refused when they appear as real statement structure.

import { describe, expect, it } from 'vitest';
import { ReplayGuardConfigError } from '../../src/replay-guard/index.js';
import { replayStatement } from '../../src/replay-guard/postgres-statement.js';

describe('replayStatement PostgreSQL quoting', () => {
  it('does not translate placeholders inside quoted comments', () => {
    // Comment markers and the statement terminator inside a string literal
    // are inert; only the bare marker outside is translated.
    expect(replayStatement("SELECT '-- ? /* ; */' AS value, ? AS p"))
      .toBe("SELECT '-- ? /* ; */' AS value, $1 AS p");
    // A line comment hides placeholders and the terminator to end of line.
    expect(replayStatement('SELECT ? -- ? ; COMMIT\n, ?'))
      .toBe('SELECT $1 -- ? ; COMMIT\n, $2');
    // Nested block comments hide their contents as one trivia unit.
    expect(replayStatement('/* outer /* inner ? ; */ still ? */ SELECT ?'))
      .toBe('/* outer /* inner ? ; */ still ? */ SELECT $1');
  });

  it('keeps placeholders and terminators inside dollar-quoted bodies inert', () => {
    expect(replayStatement('SELECT $$literal; -- ?$$, ?'))
      .toBe('SELECT $$literal; -- ?$$, $1');
    expect(replayStatement('SELECT $body$COMMIT; ?$body$, ?, $x$;$x$, ?'))
      .toBe('SELECT $body$COMMIT; ?$body$, $1, $x$;$x$, $2');
  });

  it('honours escape strings and doubled quotes', () => {
    expect(replayStatement("SELECT E'escaped \\' ; ?', ?"))
      .toBe("SELECT E'escaped \\' ; ?', $1");
    expect(replayStatement("SELECT E'back\\\\', ?"))
      .toBe("SELECT E'back\\\\', $1");
    expect(replayStatement("SELECT E'it''s ?', ?"))
      .toBe("SELECT E'it''s ?', $1");
    expect(replayStatement("SELECT 'it''s ; ?', ?"))
      .toBe("SELECT 'it''s ; ?', $1");
  });

  it('does not translate placeholders inside quoted identifiers', () => {
    expect(replayStatement('SELECT "weird?;name" FROM t WHERE x = ?'))
      .toBe('SELECT "weird?;name" FROM t WHERE x = $1');
  });

  it('allows one trailing terminator but refuses smuggled structure', () => {
    expect(replayStatement('SELECT 1;')).toBe('SELECT 1;');
    expect(() => replayStatement('/* lead */ COMMIT')).toThrow(ReplayGuardConfigError);
    expect(() => replayStatement('-- lead\nROLLBACK')).toThrow(ReplayGuardConfigError);
    expect(() => replayStatement('SELECT $tag$;$tag$; SELECT 2')).toThrow(ReplayGuardConfigError);
    expect(() => replayStatement("SELECT ';'; SELECT 2")).toThrow(ReplayGuardConfigError);
  });

  it('refuses unterminated quoting and trivia-only statements', () => {
    expect(() => replayStatement('SELECT $$unclosed')).toThrow(ReplayGuardConfigError);
    expect(() => replayStatement('/* unclosed')).toThrow(ReplayGuardConfigError);
    expect(() => replayStatement("SELECT 'unclosed")).toThrow(ReplayGuardConfigError);
    expect(() => replayStatement('/* only a comment */ -- done')).toThrow(ReplayGuardConfigError);
    expect(() => replayStatement('')).toThrow(ReplayGuardConfigError);
  });
});
