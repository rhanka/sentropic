import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createWorkstation, NOT_EMPTY, NOTHING, withBlock, type Workstation } from './support.js';

let station: Workstation;
beforeEach(() => { station = createWorkstation(); });
afterEach(() => station.remove());

// Payload keys: hooks reference of Claude Code, and the h2a capture record for 2.1.330.
const payload = (event: string, more: object = {}): object => ({ session_id: 'c-1', transcript_path: '/nowhere.jsonl', cwd: station.enrolled, hook_event_name: event, ...more });
const run = (event: string, more: object = {}, env: Record<string, string> = {}): Promise<string> =>
  station.run('claude', payload(event, more), { CLAUDE_PROJECT_DIR: station.enrolled, CLAUDE_CODE_SESSION_ATTENDED: '1', H2A_SESSION_CLASS: 'human', ...env });
const question = { questions: [{ question: 'Merge?', header: 'Merge', multiSelect: false, options: [{ label: 'Yes' }, { label: 'No' }] }, { question: 'Colour?', options: [] }] };

/** A session that has its block. */
const open = async (): Promise<void> => { await run('SessionStart', { source: 'startup' }); station.sent.length = 0; };

describe('Claude Code hook', () => {
  it.each([['startup', 'start'], ['resume', 'start'], ['clear', 'start'], ['fork', 'start'], ['compact', 'compacted']])('gives the block to a session opened by %s', async (source, moment) => {
    station.answer = async () => withBlock('Data recalled.');
    expect(JSON.parse(await run('SessionStart', { source }))).toEqual({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'Data recalled.' } });
    expect(station.sent).toEqual([{ token: 'token-of-claude', message: { schemaVersion: 'sentropic.memory-hook/v1', cli: 'claude', moment, sessionId: 'c-1', startFolder: station.enrolled, masked: 0 } }]);
  });

  it('gives a block that was late with the next message of the owner, once', async () => {
    station.answer = async () => NOTHING;
    expect(await run('SessionStart', { source: 'startup' })).toContain('Memory is slow.');
    station.answer = async ({ moment }) => (moment === 'start' ? withBlock('Data recalled.') : NOTHING);
    expect(await run('Stop', { last_assistant_message: 'Done.' })).toBe('');
    expect(JSON.parse(await run('UserPromptSubmit', { prompt: 'Go.' }))).toEqual({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'Data recalled.' } });
    expect(await run('UserPromptSubmit', { prompt: 'Next.' })).toBe('');
    expect(station.moments()).toEqual(['start', 'final-answer', 'owner-text', 'start', 'owner-text']);
  });

  it('shows one line when the memory is off', async () => {
    station.answer = async () => ({ schemaVersion: 'sentropic.memory-hook-reply/v1', state: 'off', reason: 'memory-mandate-expired' });
    expect(JSON.parse(await run('SessionStart', { source: 'startup' }))).toEqual({ systemMessage: 'Memory off: memory-mandate-expired', hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: NOT_EMPTY } });
    expect(await run('UserPromptSubmit', { prompt: 'Go.' })).toBe('');
  });

  it('records what the owner typed, masked, and prints nothing', async () => {
    await open();
    expect(await run('UserPromptSubmit', { prompt: `Use ghp_${'A'.repeat(36)} for the test.` })).toBe('');
    expect(station.sent[0]!.message).toMatchObject({ moment: 'owner-text', text: 'Use [masked] for the test.', masked: 1 });
  });

  it('records the answers of a question box with their questions', async () => {
    await run('PostToolUse', { tool_name: 'AskUserQuestion', tool_input: question, tool_response: { ...question, answers: { 'Merge?': 'Yes', 'Colour?': ['red', 'blue'] }, annotations: { 'Merge?': { notes: 'after CI' } } } });
    expect(station.sent[0]!.message).toMatchObject({ moment: 'owner-answer', text: '"Merge?" -> "Yes" (after CI)\n"Colour?" -> "red, blue"' });
  });

  it('does not record a box the owner left without an answer, nor another tool', async () => {
    await run('PostToolUse', { tool_name: 'AskUserQuestion', tool_input: question, tool_response: { ...question, answers: { 'Merge?': '' }, annotations: { 'Merge?': { unanswered: true } } } });
    await run('PostToolUse', { tool_name: 'AskUserQuestion', tool_input: question, tool_response: 'The user did not answer.' });
    await run('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'ls' }, tool_response: { stdout: 'x' } });
    expect(station.sent).toEqual([]);
  });

  it('records the final answer, not an empty one', async () => {
    expect(await run('Stop', { last_assistant_message: 'Done.', stop_hook_active: false })).toBe('');
    await run('Stop', { last_assistant_message: '  ' });
    expect(station.sent.map(({ message }) => [message.moment, message.text])).toEqual([['final-answer', 'Done.']]);
  });

  it('tells the end of the session', async () => {
    expect(await run('SessionEnd', { reason: 'other' })).toBe('');
    expect(station.moments()).toEqual(['end']);
  });

  it('ignores sub-agents, sessions nobody attends and delegated jobs', async () => {
    await run('UserPromptSubmit', { prompt: 'Go.', agent_id: 'a1' });
    await run('PostToolUse', { agent_id: 'a1', tool_name: 'AskUserQuestion', tool_input: question, tool_response: { answers: { 'Merge?': 'Yes' } } });
    await run('SubagentStop', { agent_id: 'a1', last_assistant_message: 'x' });
    await run('SessionStart', { source: 'startup' }, { CLAUDE_CODE_SESSION_ATTENDED: '0' });
    await run('UserPromptSubmit', { prompt: 'Go.' }, { H2A_SESSION_CLASS: 'background' });
    await run('Stop', { last_assistant_message: 'x' }, { REMOTE_JOB_ID: 'job-1' });
    expect(station.sent).toEqual([]);
  });

  it('stays with the start folder when the session moves', async () => {
    await open();
    await run('UserPromptSubmit', { prompt: 'Go.', cwd: station.other });
    expect(station.sent[0]!.message.startFolder).toBe(station.enrolled);
    await run('UserPromptSubmit', { prompt: 'Go.', cwd: station.enrolled }, { CLAUDE_PROJECT_DIR: station.other });
    expect(station.sent).toHaveLength(1);
  });

  it('drops the scheduled prompts the CLI declared, even as plain text', async () => {
    await open();
    await run('Stop', { last_assistant_message: 'Done.', session_crons: [{ id: 'k', schedule: '* * * * *', recurring: true, prompt: 'Check the objectives.' }] });
    await run('PostToolUse', { tool_name: 'ScheduleWakeup', tool_input: { delaySeconds: 60, prompt: 'Look again.' }, tool_response: {} });
    await run('UserPromptSubmit', { prompt: 'Check the objectives.' });
    await run('UserPromptSubmit', { prompt: 'Look again.' });
    await run('UserPromptSubmit', { prompt: 'Check the objectives now.' });
    expect(station.sent.map(({ message }) => message.text)).toEqual(['Done.', 'Check the objectives now.']);
  });
});
