// SPDX-License-Identifier: Apache-2.0
import type { PeerMessage, Screen, Session } from '../types.js';
import { TEXTS } from '../terminal/texts.js';
import { visibleLine } from '../terminal/visible.js';
import { masked } from '../session/mask.js';
import type { Messages } from './index.js';
import { mailKey } from './journal.js';

export const LOOK_MS = 10_000;

/** A single reader for the timer and /inbox. The inbox is never popped. */
export function delivery(session: Session, messages: Messages, screen: Pick<Screen, 'line'>,
  verified?: (message: PeerMessage) => void, beforeClear?: ReadonlySet<string>) {
  const state = session.mail(), earlier = [...session.addresses()];
  const seen = new Set(state.received), displayed = new Set(state.displayed);
  const queue = new Map(state.pending.map(message => [mailKey(message), message]));
  let busy = false, stopped = false, address = '', trouble = '';
  let reading: Promise<number> | undefined, draining: Promise<number> | undefined;
  // A resumed conductor must see the signed envelope again before giving it to a model.
  const check = new Map([...queue].filter(([, message]) => verified && message.verified));
  for (const key of check.keys()) seen.delete(key);

  async function identify(instance: string, since: number) {
    if (stopped || instance === address) return;
    if (!earlier.some(old => old.instance === instance)) {
      await session.append({ type: 'address', instance, since });
      earlier.push({ instance, since });
    }
    address = instance;
    screen.line('notice', TEXTS.address(visibleLine(instance), process.pid, session.folder));
  }

  async function show() {
    let count = 0;
    for (const [index, message] of queue) {
      if (stopped || busy) break;
      const { box, from, id, at, text } = message, key = { box, from, id };
      if (!displayed.has(index)) {
        screen.line(message.verified ? 'notice' : 'warning',
          TEXTS.messageFrom(visibleLine(from || TEXTS.unknownSender), visibleLine(at), message.verified, visibleLine(id)));
        screen.line('message', text);
        count++;
      }
      if (verified && message.verified) {
        if (!displayed.has(index)) {
          await session.append({ type: 'displayed', key });
          displayed.add(index);
        }
        // Missing old boxes stay pending for a later check without blocking the current mailbox.
        if (!stopped && !check.has(index)) verified(message);
      } else await session.append({ type: 'handled', key });
      queue.delete(index);
    }
    return count;
  }

  function drain() {
    return draining ??= show().finally(() => { draining = undefined; });
  }

  async function read() {
    const previous = await drain();
    if (stopped) return previous;
    const found = await messages.read(earlier, seen, identify);
    const name = messages.name();
    if (name) await identify(name, Date.now());
    for (const message of found) {
      if (stopped) break;
      const index = mailKey(message);
      if (seen.has(index)) continue;
      if (beforeClear?.has(index)) {
        const { box, from, id } = message;
        await session.append({ type: 'handled', key: { box, from, id } });
        seen.add(index);
        continue;
      }
      const old = check.get(index);
      if (old) {
        const valid = message.verified && old.text === masked(message.text) && old.at === message.at;
        if (!valid) screen.line('warning', `Cannot verify waiting message ${visibleLine(old.id)}. No answer will be sent.`);
        queue.set(index, { ...old, verified: valid });
        check.delete(index);
      } else {
        await session.append({ type: 'received', message });
        queue.set(index, { ...message, text: masked(message.text) });
      }
      seen.add(index);
    }
    return previous + await drain();
  }

  function warn(error: unknown) {
    const cause = error instanceof Error ? error.message : String(error);
    if (!stopped && cause !== trouble) screen.line('warning', TEXTS.messagesTrouble(cause));
    trouble = cause;
    return -1;
  }

  return {
    seen,
    poll() {
      return reading ??= read().then(count => { trouble = ''; return count; }, warn).finally(() => { reading = undefined; });
    },
    pause() { busy = true; },
    resume() { busy = false; return drain().catch(warn); },
    stop() { stopped = true; },
  };
}
