import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createWorkstation, NOT_EMPTY, withBlock, type Workstation } from './support.js';

let station: Workstation;
beforeEach(() => { station = createWorkstation(); });
afterEach(() => station.remove());
const run = (input: object, env = {}): Promise<string> => station.run('opencode', { sessionId: 'o-1', startFolder: station.enrolled, ...input }, env);

describe('generic hook', () => {
  it('returns the reply as JSON, block included', async () => {
    station.answer = async () => withBlock('Data recalled.');
    expect(JSON.parse(await run({ moment: 'start' }))).toEqual({ block: 'Data recalled.' });
    expect(station.sent[0]).toMatchObject({ token: 'token-of-opencode', message: { cli: 'opencode', moment: 'start' } });
  });

  it('sends the first message before it asks for the block', async () => {
    expect(JSON.parse(await run({ moment: 'owner-text', text: 'Go.', opens: true }))).toEqual({ block: 'Data recalled.' });
    expect(station.moments()).toEqual(['owner-text', 'start']);
  });

  it('screens the text and applies the owner rules, like the other CLIs', async () => {
    await run({ moment: 'start' });
    station.sent.length = 0;
    expect(await run({ moment: 'owner-text', text: `ghp_${'A'.repeat(36)}` })).toBe('{}');
    await run({ moment: 'owner-text', text: '<task-notification>x</task-notification>' });
    await run({ moment: 'owner-answer', text: '"Merge?" -> "Yes"' });
    await run({ moment: 'final-answer', text: 'Done.' });
    expect(station.sent.map(({ message }) => message.text)).toEqual(['[masked]', '"Merge?" -> "Yes"', 'Done.']);
  });

  it('gives the reason when the memory is off', async () => {
    station.answer = async () => ({ schemaVersion: 'sentropic.memory-hook-reply/v1', state: 'off', reason: 'memory-authority-refused' });
    expect(JSON.parse(await run({ moment: 'start' }))).toEqual({ notice: 'Memory off: memory-authority-refused', block: NOT_EMPTY });
  });

  it('refuses an unknown moment, a missing field and a folder that is not enrolled', async () => {
    for (const input of [{ moment: 'other' }, { moment: 'start', sessionId: '' }, { moment: 'start', startFolder: 3 }, { moment: 'start', startFolder: station.other }]) {
      expect(await run(input)).toBe('{}');
    }
    expect(station.sent).toEqual([]);
  });
});
