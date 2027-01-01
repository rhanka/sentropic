import { canonicalJson } from '../canonical-json.js';
import { validateExchange } from './schema.js';
import type { ExchangeDeletion, ExchangeFile, ExchangeMessage, ExchangeThread } from './types.js';
import { fail } from './validation.js';
import { byCreation, byMessage, compareText, writeExchange } from './yaml-writer.js';

type Thread = Omit<ExchangeThread, 'messages'>;
export type Message = ExchangeMessage | ExchangeDeletion;
export interface LocatedMessage { thread: string; message: Message }

const compareRecord = (a: object, b: object): number => compareText(canonicalJson(a), canonicalJson(b));

export function flatten(file: ExchangeFile) {
  const threads = new Map<string, Thread>();
  const messages = new Map<string, LocatedMessage>();
  for (const { messages: items, ...thread } of file.threads ?? []) {
    threads.set(thread.id, thread);
    for (const message of items ?? []) messages.set(message.id, { thread: thread.id, message });
  }
  return { threads, messages };
}

export function differentAuthors(a: Message, b: Message): boolean {
  return !('deleted' in a) && !('deleted' in b) &&
    (a.name !== b.name || a.key !== b.key || a.agent !== b.agent);
}

export function compareMessage(a: LocatedMessage, b: LocatedMessage): number {
  const left = a.message;
  const right = b.message;
  if ('deleted' in left) return 'deleted' in right ? compareRecord(a, b) : 1;
  if ('deleted' in right) return -1;
  if (a.thread !== b.thread || differentAuthors(left, right)) return 0;
  return left.rev - right.rev || compareText(left.edited ?? left.created, right.edited ?? right.created)
    || compareRecord(a, b);
}

export function compareThread(a: Thread, b: Thread): number {
  return a.rev - b.rev || Number(a.state === 'open') - Number(b.state === 'open') || compareRecord(a, b);
}

export function assemble(document: ExchangeFile['document'], records: ReturnType<typeof flatten>): ExchangeFile {
  const grouped = new Map<string, Message[]>();
  for (const { thread, message } of records.messages.values()) {
    const group = grouped.get(thread);
    if (group) group.push(message);
    else grouped.set(thread, [message]);
  }
  const threads = [...records.threads.values()].sort(byCreation).map(thread => {
    const messages = grouped.get(thread.id)?.sort(byMessage);
    return messages ? { ...thread, messages } : thread;
  });
  const file: ExchangeFile = {
    format: 'comments-exchange/1', output: 'full', document,
    ...(threads.length ? { threads } : {}),
  };
  writeExchange(file);
  return file;
}

function retain<T>(target: Map<string, T>, source: Map<string, T>, compare: (a: T, b: T) => number): void {
  for (const [id, value] of source) {
    const existing = target.get(id);
    if (existing === undefined || compare(value, existing) > 0) target.set(id, value);
  }
}

export function mergeExchange(a: ExchangeFile, b: ExchangeFile): ExchangeFile {
  validateExchange(a);
  validateExchange(b);
  if (a.document.id !== b.document.id) fail('document.id', 'other-document');
  const records = flatten(a);
  const incoming = flatten(b);
  retain(records.threads, incoming.threads, compareThread);
  retain(records.messages, incoming.messages, compareMessage);
  return assemble(compareRecord(a.document, b.document) >= 0 ? a.document : b.document, records);
}
