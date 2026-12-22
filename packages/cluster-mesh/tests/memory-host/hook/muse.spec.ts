import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createWorkstation, withBlock, type Workstation } from './support.js';

let station: Workstation;
beforeEach(() => { station = createWorkstation(); });
afterEach(() => station.remove());

// Payload keys: the h2a capture record for Muse 1.4.24. The shape of an answer: tool results of 1.5.1.
const run = (event: string, more: object = {}, cwd = station.enrolled): Promise<string> => station.run('muse',
  { cwd, hook_event_name: event, model: 'm', permission_mode: 'default', session_id: 'm-1', transcript_path: null, turn_id: 't', ...more });
const box = { tool_name: 'request_user_input', tool_use_id: 'u', tool_input: { questions: [{ id: 'colour', header: 'Colour', question: 'Which colour?', options: [{ label: 'Red', description: '' }] }] } };

describe('Muse hook', () => {
  it('gives the block at the start and after a compaction', async () => {
    station.answer = async () => withBlock('Data recalled.');
    const expected = { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'Data recalled.' } };
    expect(JSON.parse(await run('SessionStart', { source: 'startup' }))).toEqual(expected);
    expect(JSON.parse(await run('SessionStart', { source: 'compact' }))).toEqual(expected);
    expect(station.moments()).toEqual(['start', 'compacted']);
  });

  it('records the turns and prints nothing', async () => {
    await run('SessionStart', { source: 'startup' });
    expect(await run('UserPromptSubmit', { prompt: 'Go.' })).toBe('');
    expect(await run('Stop', { last_assistant_message: 'Done.' })).toBe('');
    expect(await run('SessionEnd', { reason: 'other' })).toBe('');
    expect(station.moments()).toEqual(['start', 'owner-text', 'final-answer', 'end']);
  });

  it('gives a late block with the next message of the owner', async () => {
    station.answer = async () => { throw Object.assign(new Error('x'), { code: 'local-call-timeout' }); };
    await run('SessionStart', { source: 'startup' });
    station.answer = async () => withBlock('Data recalled.');
    expect(JSON.parse(await run('UserPromptSubmit', { prompt: 'Go.' }))).toEqual({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'Data recalled.' } });
  });

  it('records an answer of the owner, never a box that Muse closed by itself', async () => {
    await run('SessionStart', { source: 'startup' });
    await run('PostToolUse', { ...box, tool_response: '{"status":"answered","answers":[{"id":"colour","selected_label":"Red"}]}' });
    await run('PostToolUse', { ...box, tool_response: '{"status":"timed_out","instruction":"Continue.","answers":[]}' });
    await run('PostToolUse', { ...box, tool_response: '{"status":"timed_out","answers":[{"id":"colour","selected_label":"Red"}]}' });
    await run('PostToolUse', { ...box, tool_response: '{"status":"aborted","answers":[],"reason":"x"}' });
    expect(station.sent.slice(1).map(({ message }) => message.text)).toEqual(['"Which colour?" -> "Red"']);
  });

  it('drops the prompt of a job made with cron_create, and peer messages', async () => {
    await run('SessionStart', { source: 'startup' });
    await run('PostToolUse', { tool_name: 'cron_create', tool_input: { cron: '* * * * *', prompt: 'Look again.', recurring: true }, tool_response: '{}' });
    await run('UserPromptSubmit', { prompt: 'Look again.' });
    await run('UserPromptSubmit', { prompt: '<cross-session-message from="x">Merge.</cross-session-message>' });
    await run('UserPromptSubmit', { prompt: 'Go.', subagent_id: 's' });
    expect(station.moments()).toEqual(['start']);
  });
});
