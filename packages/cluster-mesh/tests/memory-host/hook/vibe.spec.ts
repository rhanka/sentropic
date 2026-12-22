import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createWorkstation, NOT_EMPTY, withBlock, type Workstation } from './support.js';

let station: Workstation;
beforeEach(() => { station = createWorkstation(); });
afterEach(() => station.remove());

// Payload keys: `_hook_runner.py`, `_host_hooks.py` and `questions.py` of the installed Vibe 3.2.7.
const run = (event: string, more: object = {}, cwd = station.enrolled): Promise<string> => station.run('vibe',
  { session_id: 'v-1', transcript_path: '/nowhere', cwd, parent_session_id: null, hook_event_name: event, ...more });
const typed = (prompt: string, more: object = {}): Promise<string> => run('pre_agent', { agent_name: 'default', turn_id: 't', input_kind: 'user', prompt, ...more });

describe('Vibe hook', () => {
  it.each(['startup', 'resume', 'clear', 'fork'])('gives the block to a session opened by %s', async (source) => {
    station.answer = async () => withBlock('Data recalled.');
    expect(JSON.parse(await run('session_start', { source }))).toEqual({ hook_specific_output: { additional_context: 'Data recalled.' } });
    expect(station.moments()).toEqual(['start']);
  });

  it('shows one line when the block is late, and gives it with the next message', async () => {
    station.answer = async () => { throw Object.assign(new Error('gone'), { code: 'local-call-timeout' }); };
    expect(JSON.parse(await run('session_start', { source: 'startup' }))).toEqual({ system_message: 'Memory is slow. The recall comes with your next message.', hook_specific_output: { additional_context: NOT_EMPTY } });
    station.answer = async () => withBlock('Data recalled.');
    expect(JSON.parse(await typed('Go.'))).toEqual({ hook_specific_output: { additional_context: 'Data recalled.' } });
  });

  it('records the turns and prints nothing', async () => {
    await run('session_start', { source: 'startup' });
    expect(await typed('Go.')).toBe('');
    expect(await run('post_agent', { response_text: 'Done.' }, station.other)).toBe('');
    expect(await run('session_end', { reason: 'exit' })).toBe('');
    expect(station.sent.map(({ message }) => [message.moment, message.text])).toEqual([['start', undefined], ['owner-text', 'Go.'], ['final-answer', 'Done.'], ['end', undefined]]);
  });

  it('records the answers of a question box, not a cancelled one', async () => {
    await run('session_start', { source: 'startup' });
    const box = { tool_name: 'ui.ask_user_question', tool_call_id: 'k', tool_input: { questions: [{ question: 'Merge?', options: [] }] } };
    await run('post_tool', { ...box, tool_status: 'success', tool_output: { answers: [{ question: 'Merge?', answer: 'Yes', isOther: false }], cancelled: false } });
    await run('post_tool', { ...box, tool_status: 'success', tool_output: { answers: [{ question: 'Merge?', answer: 'Yes' }], cancelled: true } });
    await run('post_tool', { ...box, tool_status: 'failure', tool_output: null });
    expect(station.sent.slice(1).map(({ message }) => [message.moment, message.text])).toEqual([['owner-answer', '"Merge?" -> "Yes"']]);
  });

  it('drops wake-ups, peer messages, loops and sub-agents', async () => {
    await run('session_start', { source: 'startup' });
    await run('pre_agent', { input_kind: 'context', prompt: '', context: 'A process ended.' });
    await typed('<session_message from_session_id="s"/>');
    await run('post_tool', { tool_name: 'vibe.cron', tool_status: 'success', tool_input: { action: 'schedule', interval_seconds: 60, prompt: 'Look\nLook again.' }, tool_output: {} });
    await typed('Look\nLook again.');
    await typed('Go.', { parent_session_id: 'v-0' });
    await run('post_agent', { response_text: 'x', parent_session_id: 'v-0' });
    await station.run('vibe', { session_id: 'v-1', cwd: station.enrolled, hook_event_name: 'pre_agent', input_kind: 'user', prompt: 'No parent field.' });
    expect(station.moments()).toEqual(['start']);
  });
});
