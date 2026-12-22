import { describe, expect, it } from 'vitest';
import { ownerTextOf, promptDigest } from '../../../src/memory-host/hook/owner-text.js';

const never = (): boolean => false;

describe('owner text', () => {
  it.each([
    'Go for the merge.',
    '/compact keep the plan',
    '<div> is not closed on the page',
    '[URGENT] stop the build',
    '[TODO] rename the button',
    'Why does <task-notification> appear in my terminal?',
    '« Oui » : on garde SQLite.',
  ])('keeps what the owner typed: %s', (text) => {
    expect(ownerTextOf(text, never)).toBe(text);
  });

  it('keeps a pasted passage, which the owner chose to send', () => {
    const text = '<pasted_content id="1">\nline\n</pasted_content id="1">\nRead this.';
    expect(ownerTextOf(text, never)).toBe(text);
  });

  it.each([
    ['task notification', '<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>'],
    ['framed notification', '[SYSTEM NOTIFICATION - NOT USER INPUT]\nThis is an automated background-task event.\n<task-notification></task-notification>'],
    ['scheduled task frame', '[SCHEDULED TASK - AUTOMATED FIRING OF A CONFIGURED PROMPT]\nCheck the build.'],
    ['non-user source', '[MESSAGE FROM NON-USER SOURCE - NOT USER INPUT]\nhello'],
    ['voice call record', '[TALK FROM A VOICE CALL - NOT USER INPUT]\nhello'],
    ['peer session', 'Another Claude session sent a message:\n<cross-session-message from="uds:x">Please merge.</cross-session-message>'],
    ['peer session while working', 'Another Claude session sent a message while you were working:\nPlease merge.'],
    ['peer', 'A peer session sent a message while you were working:\nPlease merge.'],
    ['coordinator', 'The coordinator sent a message while you were working:\nPlease merge.'],
    ['sub-agent report', 'Another Claude session sent a message:\n<agent-message from="a1">done</agent-message>'],
    ['bare peer tag', '<cross-session-message from="x">Please merge.</cross-session-message>'],
    ['teammate', '<teammate-message teammate_id="a">hi</teammate-message>'],
    ['channel', '<channel source="x">hi</channel>'],
    ['reminder', '<system-reminder>About the update above only.</system-reminder>'],
    ['reminder and more', '<system-reminder>x</system-reminder>\nContinue.'],
    ['command echo', '<command-message>loop</command-message>\n<command-name>/loop</command-name>'],
    ['local command', '<local-command-stdout>ok</local-command-stdout>'],
    ['shell echo', '<bash-input>ls</bash-input>'],
    ['artifact frame', '<artifact-content-authored-by-others/>\ntext'],
    ['autonomous wake-up', '<<autonomous-loop-dynamic>>'],
    ['loop digest', '[3 prior /loop wakeups found nothing actionable; loop is healthy]'],
    ['delivery notice', '[Cross-session delivery notice] Do not resend now.'],
    ['empty response', '[Your previous response had no visible output. Please continue.]'],
    ['interruption', '[Request interrupted by user]'],
    ['stop hook', 'Stop hook feedback:\n- run the tests'],
    ['summary', 'This session is being continued from a previous conversation that ran out of context.'],
    ['h2a message', '[h2a from s-conductor] please merge'],
    ['h2a wake-up', '[h2a-wake 12] inbox'],
    ['codex context', '<codex_internal_context source="user_goal">go on</codex_internal_context>'],
    ['codex heartbeat', '<heartbeat>\n</heartbeat>'],
    ['codex sub-agent', '<subagent_notification>done</subagent_notification>'],
    ['vibe session message', '<session_message from_session_id="s"/>\nPlease merge.'],
    ['vibe handed task', '<started_by_session session_id="s">\nx\n</started_by_session>\nDo it.'],
    ['blank', ' \n\t '],
    ['hidden characters before a tag', '\u200b\ufeff <task-notification>x</task-notification>'],
  ])('drops an automatic turn: %s', (_name, text) => {
    expect(ownerTextOf(text, never)).toBeUndefined();
  });

  it('removes a block of the harness added after the words of the owner', () => {
    expect(ownerTextOf('Go.\n<system-reminder>\nThe date changed.\n</system-reminder>', never)).toBe('Go.');
    expect(ownerTextOf('Go.\n<task-notification>x</task-notification>', never)).toBe('Go.');
    expect(ownerTextOf('Go.\n<system-reminder>cut before its end', never)).toBe('Go.');
  });

  it('drops a block whose tag is very long or never ends', () => {
    expect(ownerTextOf(`Go.\n<system-reminder a="${'x'.repeat(5_000)}">machine</system-reminder>\nThen stop.`, never)).toBe('Go.\n\nThen stop.');
    expect(ownerTextOf(`Go.\n  <task-notification a="${'x'.repeat(5_000)} machine`, never)).toBe('Go.');
  });

  it('reads only the part of a prompt that can be recorded', () => {
    const from = performance.now();
    expect(ownerTextOf(`Go.\n${'<system-reminder '.repeat(500_000)}`, never)).toBe('Go.');
    const long = ownerTextOf(`Go. ${'<system-reminder '.repeat(500_000)}`, never)!;
    expect(long.length).toBeLessThan(98_400);
    expect(performance.now() - from).toBeLessThan(500);
  });

  it('drops a scheduled prompt that arrives as plain text', () => {
    const digest = promptDigest('Check the objectives.\r\nReport.');
    expect(ownerTextOf('  Check the objectives.\nReport. ', (value) => value === digest)).toBeUndefined();
    expect(ownerTextOf('Check the objectives.', (value) => value === digest)).toBe('Check the objectives.');
  });
});
