import type { SessionEvent, SessionPage } from '../../../../packages/llm-mesh/src/sessions/contract.js';
import type { createSessionStore } from '../store/db.js';
import type { createPageChannel, PagePortOptions } from './channel.js';
import type { SavedFollow } from './follow.js';
import { samePage } from './sites.js';

async function readFollowPage(store: ReturnType<typeof createSessionStore>, channel: ReturnType<typeof createPageChannel>,
  binding: PagePortOptions['binding'], follow: SavedFollow) {
  const row = await store.get(follow.id);
  if (!row) throw Error('not_open');
  const current = await channel.locate(row.record);
  if (typeof current === 'string') throw Error(current);
  if (!samePage(current, follow.target)) throw Error('wrong_session');
  const page = await channel.command<SessionPage | { reason: string }>(current,
    { type: 'web-sessions:page', action: 'read', binding: await binding(row.record) });
  if ('reason' in page) throw Error(page.reason);
  if (page.cursor !== follow.cursor) throw Error('wrong_session');
  return page;
}

export async function saveFollowUpdate(store: ReturnType<typeof createSessionStore>, channel: ReturnType<typeof createPageChannel>,
  binding: PagePortOptions['binding'], follow: SavedFollow, event: SessionEvent, observed?: string) {
  if (event.type === 'refused') throw Error(event.data.reason);
  const page = await readFollowPage(store, channel, binding, follow);
  const tail = page.turns.at(-1);
  const answer = tail?.role === 'assistant' ? tail : undefined;
  const done = event.type === 'done' ? event : undefined;
  const metadata = done?.data.metadata;
  if (done && metadata?.turnKey && (answer?.key !== metadata.turnKey || answer?.text !== observed)) {
    throw Error('site_changed');
  }
  const state = done ? metadata?.state === 'complete' ? 'complete' : 'doubtful' : 'running';
  await store.savePage(follow.id, { ...page, turns: page.turns.map(turn => turn === answer ? { ...turn, state } : turn) });
  const replacement = answer && { type: 'content_replace' as const, data: { turnKey: answer.key, text: answer.text } };
  return { answer, replacement, done, state, forward: state === 'complete' && metadata?.observedRunning === true };
}
