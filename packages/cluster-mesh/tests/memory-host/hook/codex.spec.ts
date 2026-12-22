import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createWorkstation, NOT_EMPTY, withBlock, type Workstation } from './support.js';

let station: Workstation;
beforeEach(() => { station = createWorkstation(); });
afterEach(() => station.remove());

// Payload keys: the JSON schemas embedded in codex 0.177.1.
const run = (event: string, more: object = {}, cwd = station.enrolled): Promise<string> => station.run('codex',
  { cwd, hook_event_name: event, model: 'm', permission_mode: 'default', session_id: 'x-1', transcript_path: null, turn_id: 't', ...more });
const open = (cwd?: string): Promise<string> => run('SessionStart', { source: 'startup' }, cwd);

describe('codex hook', () => {
  it('gives the block at the start and after a compaction', async () => {
    station.answer = async () => withBlock('Data recalled.');
    const expected = { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'Data recalled.' } };
    expect(JSON.parse(await open())).toEqual(expected);
    expect(JSON.parse(await run('SessionStart', { source: 'compact' }, station.other))).toEqual(expected);
    expect(station.sent.map(({ message }) => [message.moment, message.startFolder])).toEqual([['start', station.enrolled], ['compacted', station.enrolled]]);
  });

  it('answers an empty object everywhere else: codex refuses a stop hook without JSON', async () => {
    await open();
    expect(await run('UserPromptSubmit', { prompt: 'Go.' })).toBe('{}');
    expect(await run('Stop', { last_assistant_message: 'Done.', stop_hook_active: false })).toBe('{}');
    expect(await run('SessionEnd', { reason: 'other' })).toBe('{}');
    expect(station.moments()).toEqual(['start', 'owner-text', 'final-answer', 'end']);
  });

  it('shows one line when the block is late, and gives it with the next message', async () => {
    station.answer = async () => ({ schemaVersion: 'sentropic.memory-hook-reply/v1', state: 'degraded', reason: 'memory-store-busy' });
    expect(JSON.parse(await open())).toEqual({ systemMessage: 'Memory is slow. The recall comes with your next message.', hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: NOT_EMPTY } });
    station.answer = async () => withBlock('Data recalled.');
    expect(JSON.parse(await run('UserPromptSubmit', { prompt: 'Go.' }))).toEqual({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'Data recalled.' } });
  });

  it('records the answers of a question box, given as text or as an object', async () => {
    await open();
    const tool = { tool_name: 'request_user_input', tool_use_id: 'u', tool_input: { questions: [{ id: 'q1', header: 'Merge', question: 'Merge?', options: [{ label: 'Yes', description: '' }] }] } };
    await run('PostToolUse', { ...tool, tool_response: '{"answers":{"q1":{"answers":["Yes","user_note: after CI"]}}}' });
    await run('PostToolUse', { ...tool, tool_response: { answers: { q1: { answers: ['No'] } } } });
    await run('PostToolUse', { ...tool, tool_response: { answers: {} } });
    expect(station.sent.slice(1).map(({ message }) => [message.moment, message.text])).toEqual([
      ['owner-answer', '"Merge?" -> "Yes, user_note: after CI"'], ['owner-answer', '"Merge?" -> "No"']]);
  });

  it('ignores sub-agents', async () => {
    await open();
    await run('UserPromptSubmit', { prompt: 'Go.', agent_id: 'a', agent_type: 'worker' });
    await run('SubagentStop', { agent_id: 'a', last_assistant_message: 'x' });
    expect(station.moments()).toEqual(['start']);
  });

  it('keeps the start folder when the session moves, both ways', async () => {
    await open();
    await run('UserPromptSubmit', { prompt: 'Go.' }, station.other);
    expect(station.sent[1]!.message.startFolder).toBe(station.enrolled);
    station.sent.length = 0;
    await run('SessionStart', { source: 'startup', session_id: 'x-2' }, station.other);
    await run('UserPromptSubmit', { prompt: 'Go.', session_id: 'x-2' });
    expect(station.sent).toEqual([]);
  });

  it('forgets the folder of a session resumed elsewhere', async () => {
    await open();
    await run('SessionStart', { source: 'resume' }, station.other);
    await run('UserPromptSubmit', { prompt: 'Go.' });
    expect(station.moments()).toEqual(['start']);
  });
});
