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
  const pageBinding = await binding(row.record);
  const page = await channel.command<SessionPage | { reason: string }>(current,
    { type: 'web-sessions:page', action: 'read', binding: pageBinding });
  if ('reason' in page) throw Error(page.reason);
  if (page.cursor !== follow.cursor) throw Error('wrong_session');
  return { page, pageBinding };
}

export async function saveFollowUpdate(store: ReturnType<typeof createSessionStore>, channel: ReturnType<typeof createPageChannel>,
  binding: PagePortOptions['binding'], follow: SavedFollow, event: SessionEvent, observed?: string) {
  if (event.type === 'refused') throw Error(event.data.reason);
  const { page, pageBinding } = await readFollowPage(store, channel, binding, follow);
  const tail = page.turns.at(-1);
  const answer = tail?.role === 'assistant' ? tail : undefined;
  const done = event.type === 'done' ? event : undefined;
  const metadata = done?.data.metadata;
  if (done && metadata?.turnKey && (answer?.key !== metadata.turnKey || answer?.text !== observed)) {
    throw Error('site_changed');
  }
  const checked = metadata?.state === 'complete' && await channel.command<{ unchanged?: boolean }>(follow.target,
    { type: 'web-sessions:page', action: 'verify-completion', watchId: follow.watchId, binding: pageBinding });
  const state = done ? checked && checked.unchanged ? 'complete' : 'doubtful' : 'running';
  if (done && metadata) done.data.metadata = { ...metadata, state };
  await store.savePage(follow.id, { ...page, turns: page.turns.map(turn => turn === answer ? { ...turn, state } : turn) });
  const replacement = answer && { type: 'content_replace' as const, data: { turnKey: answer.key, text: answer.text } };
  return { answer, replacement, done, state, forward: state === 'complete' && metadata?.observedRunning === true };
}
