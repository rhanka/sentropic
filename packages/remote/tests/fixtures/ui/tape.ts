import type { ChatEvent, Fields } from '../../../src/ui/chat/reader.ts';

/** Records one turn as the site sends it: ordered by `sequence`, from 1. */
export function tape(streamId: string) {
  const events: ChatEvent[] = [];
  const emit = (type: string, data: Fields) => { events.push({ type, streamId, sequence: events.length + 1, data } as ChatEvent); };
  return {
    events, emit,
    user(content: string) {
      emit('status', { state: 'user_message', message: { id: streamId + '-prompt', role: 'user', content, createdAt: '2026-12-23T22:00:00.000Z' } });
    },
    words(text: string) { for (const delta of text.match(/\S+\s*/gu) ?? []) emit('content_delta', { delta }); },
    tool(tool_call_id: string, name: string, args: object, output?: string, status = 'completed') {
      emit('tool_call_start', { tool_call_id, name, args: '' });
      emit('tool_call_delta', { tool_call_id, delta: JSON.stringify(args) });
      if (output !== undefined) emit('tool_call_result', { tool_call_id, result: { status, output } });
    },
    done(finishReason = 'stop') { emit('done', { finishReason }); },
  };
}

/** Keyboard menu review: source, edit, failed test and successful rerun. */
export function menuReview(streamId = 'weekly') {
  const turn = tape(streamId);
  turn.user('Fix the keyboard focus when the menu closes.');
  turn.words('The menu loses focus on Escape. I’ll check which button opened it.');
  turn.tool('data', 'Read', { file_path: 'src/menu.ts' }, 'function closeMenu() { menu.hidden = true; }');
  turn.tool('fix', 'Edit', { file_path: 'src/menu.ts', old_string: 'closeMenu()', new_string: 'closeMenu(); trigger.focus()' }, 'OK');
  turn.words('The menu now restores focus to its trigger.');
  turn.tool('test', 'Bash', { command: 'make test-ui SCOPE=menu' }, 'Expected the trigger to have focus', 'failed');
  turn.words('One test still expects focus on the first item.');
  turn.tool('pass', 'Bash', { command: 'make test-ui SCOPE=menu' }, '3 passed · 0 failed');
  turn.words('All three checks passed.');
  turn.done();
  return turn.events;
}

/** A regression test awaiting write approval. `ask` overrides request details. */
export function saveMenuTest(ask: Fields = {}) {
  const turn = tape('report');
  turn.user('Add a regression test for Escape.');
  turn.words('I’ve prepared the test. I need your permission to write the file.');
  turn.emit('status', {
    state: 'approval_required', displayId: 'save', toolName: 'Write', toolCallId: 'save', detail: 'Create the menu focus test?',
    target: 'tests/menu-focus.spec.ts', scope: 'tests/', argsDigest: 'example', expiresAt: Date.now() + 30 * 86_400_000, ...ask,
  });
  return turn.events;
}

/** The same events in the shape of an older page: no `sequence`, no date. */
export const pageOf = (events: readonly ChatEvent[]) =>
  events.map(({ type, streamId, data }) => ({ streamId, eventType: type, data }));
