import assert from 'node:assert/strict';
import { test } from 'node:test';
import { onPage } from './page-fixture.mjs';

test('tag-without-rule-is-text: only the last complete, unquoted tag of a live source rule is actionable', async () => {
  const checked = await onPage('', ['../../../packages/llm-mesh/src/sessions/tags'], () => {
    const rule = { from: 'a', ref: 'example', kinds: ['question'], until: new Date(10).toISOString() };
    const tag = '[[h2a:v1:question ref=example]] ask this [[/h2a]]';
    const parse = (text, state = 'complete', from = 'a', rules = [rule], now = 0) =>
      !!fixture.findDriveTag({ role: 'assistant', state, text }, from, rules, now);
    return [parse(tag), parse(tag + '\n\n' + tag), parse(tag, 'doubtful'), parse(tag, 'complete', 'b'),
      parse(tag, 'complete', 'a', []), parse(tag, 'complete', 'a', [rule], 10), parse(`> ${tag}`),
      parse('```js\n' + tag), parse('```js\n' + tag + '\n```'), parse('    ' + tag),
      parse(`<blockquote>\n${tag}`), parse(tag + '\ntext'), parse(tag.replace('ask this', 'a'.repeat(4_001)))];
  });
  assert.deepEqual(Array.from(checked), [true, true, false, false, false, false, false, false, false, false, false, false, false]);
});

test('work-rule-starts-as-ask: the worker defaults a work destination to approval', async () => {
  const result = await onPage('', ['../../../packages/llm-mesh/src/sessions/rules'], () => {
    const options = { from: 'a', to: 'b', mode: 'send', returnAnswer: false, kinds: ['question'] };
    const rule = fixture.makeDriveRule(options, { id: 'b', accountKind: 'work' }, 'token', 0);
    return [rule.mode, rule.maxPerDay, Date.parse(rule.until)];
  });
  assert.deepEqual(Array.from(result), ['ask', 10, 7 * 86_400_000]);
});

test('rule-limits-hold: same target, expiry, daily and automatic limits gate the request', async () => {
  const result = await onPage('', ['../../../packages/llm-mesh/src/sessions/rules'], () => {
    const make = options => fixture.makeDriveRule({ from: 'a', to: 'b', mode: 'send', returnAnswer: false,
      kinds: ['question'], ...options }, { id: 'b', accountKind: 'personal' }, 'token', 0);
    const rule = make({ maxPerDay: 2, days: 1 });
    return [fixture.ruleDecision(rule, 1, 2, 0, false), fixture.ruleDecision(rule, 2, 2, 0, true),
      fixture.ruleDecision(rule, 1, 3, 0, false), fixture.ruleDecision(rule, 1, 3, 0, true),
      fixture.ruleDecision(rule, 0, 0, 86_400_000, true),
      ...[{ to: 'c' }, { days: 31 }, { maxPerDay: 51 }].map(input => { try { make(input); return false; } catch { return true; } })];
  });
  assert.deepEqual(Array.from(result), [3, 'limit', 'ask', 1, 'expired', true, true, true]);
});
