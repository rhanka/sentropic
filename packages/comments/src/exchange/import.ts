import { canonicalJson } from '../canonical-json.js';
import { answerBody } from './answers.js';
import { assemble, compareMessage, compareThread, differentAuthors, flatten, type LocatedMessage } from './merge.js';
import { fitsThread } from './places.js';
import type { DocumentView, ExchangeFile, ExchangeMessage, ExchangeThread, ImportPlan } from './types.js';
import { writeExchange } from './yaml-writer.js';

export interface ImportAcceptance { changed: boolean; deleted: boolean; own: boolean; states: boolean }

function differences(a: LocatedMessage, b: LocatedMessage): boolean {
  if ('deleted' in a.message || 'deleted' in b.message || a.message.rev !== b.message.rev) return false;
  const { name: _leftName, key: _leftKey, ...left } = a.message;
  const { name: _rightName, key: _rightKey, ...right } = b.message;
  return canonicalJson(left) !== canonicalJson(right);
}

function author({ name, key, agent }: ExchangeMessage): string {
  return `${name} (${key}${agent ? ', agent' : ''})`;
}

function metadata({ place, version }: Omit<ExchangeThread, 'messages'>) {
  return version === undefined ? { place } : { place, version };
}

export function planImport(local: ExchangeFile, file: ExchangeFile, ownKey: string, view: DocumentView | null): ImportPlan {
  writeExchange(local);
  writeExchange(file);
  const otherDocument = file.document.id !== local.document.id;
  const before = flatten(otherDocument ? { ...local, document: file.document, threads: undefined } : local);
  const plan: ImportPlan = { file, otherDocument, same: 0, added: [], changed: [], deleted: [], own: [], lost: [],
    states: [], metadata: [], different: [] };
  const records = flatten(file);
  for (const [id, incoming] of records.messages) {
    const existing = before.messages.get(id);
    const next = incoming.message;
    const previous = existing?.message;
    if (existing && !('deleted' in existing.message) && !('deleted' in next) && existing.thread !== incoming.thread) {
      plan.different.push({ id, kind: 'thread', kept: existing.thread, other: incoming.thread });
      continue;
    }
    if (previous && !('deleted' in previous) && !('deleted' in next) && differentAuthors(next, previous)) {
      plan.different.push({ id, kind: 'author', kept: author(previous), other: author(next) });
      continue;
    }
    const order = existing ? compareMessage(incoming, existing) : 1;
    if (existing && differences(incoming, existing) && previous && !('deleted' in previous) && !('deleted' in next)) {
      const bodies = [answerBody(next), answerBody(previous)];
      plan.different.push({ id, kind: 'message', kept: bodies[order > 0 ? 0 : 1], other: bodies[order > 0 ? 1 : 0] });
    }
    if (order <= 0) {
      plan.same++;
      continue;
    }
    if ('deleted' in next) plan.deleted.push(id);
    else if (!previous) plan.added.push(id);
    else plan.changed.push(id);
    if ((previous && !('deleted' in previous) && previous.key === ownKey) ||
        (!('deleted' in next) && next.key === ownKey)) plan.own.push(id);
  }
  for (const thread of file.threads ?? []) {
    if (!view || view.id !== file.document.id || !fitsThread(thread, view)) plan.lost.push(thread.id);
    const existing = before.threads.get(thread.id);
    if (!existing) continue;
    const candidate = records.threads.get(thread.id)!;
    const incomingWins = compareThread(candidate, existing) > 0;
    if (incomingWins && existing.state !== candidate.state)
      plan.states.push({ id: thread.id, from: existing.state, to: candidate.state });
    const from = metadata(existing);
    const to = metadata(candidate);
    if (incomingWins && canonicalJson(from) !== canonicalJson(to)) plan.metadata.push({ id: thread.id, from, to });
    if (existing.rev !== thread.rev) continue;
    const { place: leftPlace, ...left } = existing;
    const { place: rightPlace, ...right } = candidate;
    const omitLabel = (place: typeof leftPlace) => {
      if (place.kind === 'document') return place;
      const { label: _label, ...rest } = place;
      return rest;
    };
    if (canonicalJson({ ...left, place: omitLabel(leftPlace) }) !== canonicalJson({ ...right, place: omitLabel(rightPlace) })) {
      const words = (place: typeof leftPlace) => place.kind === 'document' ? '' : place.quote ?? '';
      plan.different.push({ id: thread.id, kind: 'thread', kept: words(incomingWins ? rightPlace : leftPlace),
        other: words(incomingWins ? leftPlace : rightPlace) });
    }
  }
  return plan;
}

export function applyImport(local: ExchangeFile, plan: ImportPlan, ownKey: string, accept: ImportAcceptance): ExchangeFile {
  const fresh = planImport(local, plan.file, ownKey, null);
  const records = flatten(local);
  const incoming = flatten(plan.file);
  const acceptedThreads = new Set<string>();
  const reviewedStates = new Map(accept.states ? (plan.states ?? []).map(state => [state.id, state]) : []);
  const reviewedMetadata = new Map(accept.changed ? (plan.metadata ?? []).map(change => [change.id, change]) : []);
  const metadataAccepted = new Set(fresh.metadata.filter(change => {
    const reviewed = reviewedMetadata.get(change.id);
    return reviewed && canonicalJson(reviewed) === canonicalJson(change);
  }).map(change => change.id));
  const metadataChanged = new Set(fresh.metadata.map(change => change.id));
  const own = new Set(fresh.own);
  const allowed = [
    ...fresh.added,
    ...(accept.changed ? fresh.changed : []),
    ...(accept.deleted ? fresh.deleted : []),
  ];
  for (const id of allowed) {
    if (!accept.own && own.has(id)) continue;
    const item = incoming.messages.get(id)!;
    records.messages.set(id, item);
    acceptedThreads.add(item.thread);
  }
  const incomingWithMessages = new Set([...incoming.messages.values()].map(item => item.thread));
  for (const [id, thread] of incoming.threads) {
    const existing = records.threads.get(id);
    const reviewed = reviewedStates.get(id);
    const stateAccepted = existing?.state === thread.state ||
      (reviewed?.from === existing?.state && reviewed?.to === thread.state);
    if (existing ? stateAccepted && compareThread(thread, existing) > 0 &&
      (!metadataChanged.has(id) || metadataAccepted.has(id))
      : acceptedThreads.has(id) || !incomingWithMessages.has(id))
      records.threads.set(id, thread);
  }
  return assemble(local.document, records);
}
