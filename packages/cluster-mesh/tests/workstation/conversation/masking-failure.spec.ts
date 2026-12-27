import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import * as rules from '../../../src/shared/secret-values.js';
import { answer, sample, SESSION, user } from './fixtures.js';
import { ClaudeTurns } from '../../../src/workstation/conversation/claude-turns.js';
import { opened } from './poll.js';

afterEach(() => vi.restoreAllMocks());

it.each(['throw', 'timeout'] as const)('withholds only the affected text on %s and logs nothing', async fault => {
  const { stream, sent, closed, claude } = await opened();
  const outputs = [vi.spyOn(console, 'warn'), vi.spyOn(console, 'error'), vi.spyOn(console, 'info'), vi.spyOn(console, 'log')];
  const now = vi.spyOn(performance, 'now');
  const original = rules.maskValues;
  vi.spyOn(rules, 'maskValues').mockImplementation(value => {
    if (!value.includes('reject this')) return original(value);
    if (fault === 'throw') throw new Error('sensitive diagnostic');
    now.mockReturnValueOnce(performance.now() + 500);
    return value;
  });
  try {
    claude.append(answer('a', 'reject this password: moon', null), answer('b', 'continued'));
    await stream.tick();
    expect(sent.slice(2).map(r => r.payload.data.delta).join('') === '[hidden]\n\ncontinued').toBe(true);
    expect(closed).not.toHaveBeenCalled();
    expect(outputs.every(output => output.mock.calls.length === 0)).toBe(true);
  } finally { stream.close(); }
});

it('uses one neutral mark for an entire private text even beyond a cut, then continues', () => {
  const key = 'none of this ' + 'x'.repeat(105000) + '-----begin rsa private key-----\npretend';
  const turns = new ClaudeTurns(SESSION);
  const read = (text: string) => turns.read({ text, bytes: text.length, start: 0, oversized: false });
  const prompt = read(user('u', key, { promptId: 'prompt-1' }))[0]!;
  expect(prompt.kind === 'status' && prompt.data.status === 'user_message' &&
    prompt.data.metadata.text === '[hidden]').toBe(true);
  const final = 'discard this -----begin private key-----\npretend';
  const events = [...turns.preview(sample(final, { end: true })), ...read(answer('a', final, null)), ...read(answer('b', 'next'))];
  expect(events.map(e => e.kind)).toEqual(['content_delta', 'content_delta']);
  expect(events.map(e => e.kind === 'content_delta' && e.data.delta).join('') === '[hidden]\n\nnext').toBe(true);
});

it('continues after a private key arrives after an ordinary preview', async () => {
  const { stream, sent, closed, claude } = await opened(8, user('u', 'go', { promptId: 'prompt-1' }), true);
  try {
    const path = join(claude.env.HOME, '.config', 'sentropic', 'live-text', SESSION + '.live');
    writeFileSync(path, JSON.stringify(sample('Intro ', {}, claude)), { mode: 0o600 });
    await stream.tick();
    expect(sent.at(-1)?.payload.data.delta).toBe('Intro ');
    claude.append(answer('a', 'Intro -----BEGIN PRIVATE KEY-----\npretend body', null), answer('b', 'next'));
    await stream.tick();
    await stream.tick();
    expect(sent.some(r => r.kind === 'error' || /BEGIN|pretend/.test(JSON.stringify(r)))).toBe(false);
    expect(sent.slice(3).map(r => r.payload.data.delta).join('') === '[hidden]\n\nnext').toBe(true);
    expect(closed).not.toHaveBeenCalled();
  } finally { stream.close(); }
});

it('withholds unfinished context tags without retrying every opening', () => {
  const turns = new ClaudeTurns(SESSION);
  const text = answer('a', 'safe ' + '<system-reminder '.repeat(3000));
  const events = turns.read({ text, bytes: text.length, start: 0, oversized: false });
  expect(events.map(e => e.kind === 'content_delta' ? e.data.delta : '').join('') === 'safe ').toBe(true);
});

it('bounds a dense run of near matches and oversized input before regular expression work', () => {
  const turns = new ClaudeTurns(SESSION);
  for (const raw of ['eyJ-'.repeat(24000), 'token="'.repeat(120000)]) {
    const start = performance.now();
    const text = answer('a', raw);
    const events = turns.read({ text, bytes: text.length, start: 0, oversized: false });
    expect(events.map(e => e.kind === 'content_delta' ? e.data.delta : '').join('').trim() === '[hidden]').toBe(true);
    expect(performance.now() - start).toBeLessThan(200);
  }
});
