import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createWorkstation, NOT_EMPTY, NOTHING, RECORDED, withBlock, type Workstation } from './support.js';

let station: Workstation;
let transcript: string;
beforeEach(() => { station = createWorkstation(); transcript = join(station.home, 'transcript_full.jsonl'); });
afterEach(() => station.remove());

// Payload keys: `agy-customizations/docs/hooks.md`, shipped with agy 1.6.1.
const run = (event: string, more: object = {}, cwd = station.enrolled): Promise<string> => station.run('agy',
  { conversationId: 'g-1', workspacePaths: [cwd], transcriptPath: transcript, modelName: 'auto', lastUserInput: 'Go.', hookEventName: event, cwd, ...more });
const turn = (more: object = {}, cwd?: string): Promise<string> => run('PreInvocation', { invocationNum: 0, initialNumSteps: 1, ...more }, cwd);
const steps = (...lines: object[]): void => writeFileSync(transcript, lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
const asked = { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>Go.</USER_REQUEST>' };
const said = (content: string, more: object = {}): object => ({ type: 'PLANNER_RESPONSE', source: 'MODEL', content, ...more });

describe('agy hook', () => {
  it('gives the block once, on the first model call of the first turn', async () => {
    station.answer = async () => withBlock('Data recalled.');
    expect(await run('SessionStart', { lastUserInput: undefined })).toBe('{}');
    expect(station.sent).toEqual([]);
    expect(JSON.parse(await turn())).toEqual({ injectSteps: [{ systemMessage: { systemMessage: 'Data recalled.' } }] });
    expect(await turn({ invocationNum: 1 })).toBe('{}');
    expect(await turn({ lastUserInput: 'Next.' })).toBe('{}');
    expect(station.sent.map(({ message }) => [message.moment, message.text])).toEqual([['owner-text', 'Go.'], ['start', undefined], ['owner-text', 'Next.']]);
  });

  it('sends the request of the owner first, and does not wait for its reply to ask for the recall', async () => {
    await run('SessionStart');
    station.answer = ({ moment }) => (moment === 'start' ? Promise.resolve(withBlock('Data recalled.')) : new Promise(() => undefined));
    expect(await turn()).toContain('Data recalled.');
    expect(station.moments()).toEqual(['owner-text', 'start']);
  });

  it('does not lose the request of the owner when the recall never comes', async () => {
    await run('SessionStart');
    station.answer = ({ moment }) => (moment === 'start' ? new Promise(() => undefined) : Promise.resolve(RECORDED));
    expect(await turn()).toContain('Memory is slow.');
    expect(station.sent[0]!.message).toMatchObject({ moment: 'owner-text', text: 'Go.' });
  });

  it('asks again at each message of the owner until a block has come, without a second notice', async () => {
    await run('SessionStart');
    station.answer = async () => NOTHING;
    expect(await turn()).toContain('Memory is slow.');
    expect(await turn({ lastUserInput: 'Next.' })).toBe('{}');
    station.answer = async () => withBlock('Data recalled.');
    expect(JSON.parse(await turn({ lastUserInput: 'Third.' }))).toEqual({ injectSteps: [{ systemMessage: { systemMessage: 'Data recalled.' } }] });
    expect(await turn({ lastUserInput: 'Fourth.' })).toBe('{}');
    expect(station.moments()).toEqual(['owner-text', 'start', 'owner-text', 'start', 'owner-text', 'start', 'owner-text']);
  });

  it('shows one line to the owner, and another to the model, when the memory is off', async () => {
    station.answer = async () => ({ schemaVersion: 'sentropic.memory-hook-reply/v1', state: 'off', reason: 'memory-authority-refused' });
    await run('SessionStart');
    expect(JSON.parse(await turn())).toEqual({ injectSteps: [{ systemMessage: { systemMessage: '', metadata: { user_markdown: 'Memory off: memory-authority-refused' } } }, { systemMessage: { systemMessage: NOT_EMPTY } }] });
    expect(await turn({ lastUserInput: 'Next.' })).toBe('{}');
  });

  it('records the final answer from the transcript, for a normal end only', async () => {
    await run('SessionStart');
    steps(asked, said('Working.', { tool_calls: [{ name: 'run_command' }] }), { type: 'GENERIC', source: 'MODEL', content: 'ok' }, said('Done.'));
    expect(await run('Stop', { terminationReason: 'NO_TOOL_CALL' }, station.other)).toBe('{}');
    await run('Stop', { terminationReason: 'USER_CANCELED' });
    expect(station.sent.map(({ message }) => [message.moment, message.text, message.startFolder])).toEqual([['final-answer', 'Done.', station.enrolled]]);
  });

  it('finds the final answer before the notices that follow it, not before a tool that was called', async () => {
    await run('SessionStart');
    const notice = { type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: 'x' };
    steps(asked, said('Done.', { status: 'DONE' }), notice, notice);
    await run('Stop', { terminationReason: 'NO_TOOL_CALL' });
    steps(asked, said('First.'), said('Working.', { tool_calls: [{ name: 'finish' }] }), notice);
    await run('Stop', { terminationReason: 'NO_TOOL_CALL' });
    steps(asked, said('Half', { status: 'CANCELED' }));
    await run('Stop', { terminationReason: 'NO_TOOL_CALL' });
    expect(station.sent.map(({ message }) => message.text)).toEqual(['Done.']);
  });

  it('does not take the answer of an earlier turn, nor a damaged transcript', async () => {
    await run('SessionStart');
    steps(asked, said('Old.'), asked);
    await run('Stop', { terminationReason: 'NO_TOOL_CALL' });
    writeFileSync(transcript, 'not json\n');
    await run('Stop', { terminationReason: 'NO_TOOL_CALL' });
    await run('Stop', { terminationReason: 'NO_TOOL_CALL', transcriptPath: station.home });
    await run('Stop', { terminationReason: 'NO_TOOL_CALL', transcriptPath: join(station.home, 'absent') });
    expect(station.sent).toEqual([]);
  });

  it('ignores sub-agents, which have no input of the owner', async () => {
    await run('SessionStart', { conversationId: 'child' });
    await turn({ conversationId: 'child', lastUserInput: '' });
    steps(asked, said('x'));
    await run('Stop', { conversationId: 'child', lastUserInput: '', terminationReason: 'NO_TOOL_CALL' });
    expect(station.sent).toEqual([]);
  });

  it('records nothing for a conversation whose start was not seen', async () => {
    expect(await turn()).toBe('{}');
    expect(station.sent).toEqual([]);
  });
});
