// The memory process of the one local service: it joins the socket of the
// service, the journal, the recall and the text screen. It listens first, then
// opens the journal, then says ready, because loading a year of events can take
// longer than a hook waits: a text that arrives meanwhile is written in order.
import { existsSync, realpathSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SECRET_MASK } from '../live/protected-payload.js';
import { journalEntryId } from '../memory/journal-reader.js';
import type { RecallOptions } from '../memory/recall-view.js';
import { createLanePilot } from '../workstation/lane-pilot/index.js';
import type { LocalCallV1 } from '../workstation/local/frame.js';
import { runLocalModule } from '../workstation/local/module-process.js';
import { localServicePaths } from '../workstation/local/paths.js';
import { listenLocal, LocalRefusal } from '../workstation/local/server.js';
import { createScreen, createServiceScreen } from './hook/screen.js';
import type { MemoryHost, MemoryHostStatus } from './host-contract.js';
import { registerMemoryHost } from './host.js';
import { readLanesSlice } from './lanes-slice.js';
import { readTrackSlice } from './track-slice.js';
import type { HookReplyV1 } from './wire.js';

const STORE_CHECK_MS = 30_000;

/** The screen of the recall. It also counts the marks left by the hook, so that the
 * block tells how much of the shown text is masked, whoever masked it. */
export const createRecallScreen = (stateDir: string): NonNullable<RecallOptions['screen']> => (text) => {
  const screened = createScreen(stateDir)(text); // the private list is read again: a new name applies at once
  return screened && { text: screened.text, masked: screened.text.split(SECRET_MASK).length - 1 };
};

/** A workspace that recorded and has no position any more: its SQLite process ended, and the journal never reopens by itself. */
export const findLostStore = (status: MemoryHostStatus, opened: Set<string>): string | undefined => {
  for (const { workspaceId, recording, position, clients } of status.workspaces) {
    if (position !== null) opened.add(workspaceId);
    else if (recording && (opened.has(workspaceId) || clients.some(({ recordedSinceStart }) => recordedSinceStart > 0))) return workspaceId;
  }
  return undefined;
};

export interface MemoryModuleOptions {
  /** Runs once the socket answers and before the journal opens. */
  readonly beforeOpen?: () => Promise<void>;
}

export const startMemoryModule = async ({ beforeOpen }: MemoryModuleOptions = {}): Promise<{ close(): Promise<void> }> => {
  const uid = process.getuid?.() ?? -1;
  const { memorySocket, memoryStateDir: stateDir } = localServicePaths(process.env, uid);
  let host: MemoryHost | undefined;
  let open!: (host: MemoryHost) => void;
  const opening = new Promise<MemoryHost>((resolve) => { open = (ready) => { host = ready; resolve(ready); }; });

  /** The messages this process has accepted and not answered. Their hook may be gone already, so a stop waits for them. */
  const taken = new Set<Promise<HookReplyV1>>();
  const opened = new Set<string>();
  let [checking, closing] = [false, false];
  /** Only a new process opens a lost journal again, and the service starts one as soon as this one ends. */
  const checkStore = async (): Promise<void> => {
    if (checking || closing || host === undefined) return;
    checking = true;
    try {
      const lost = findLostStore(await host.status(), opened);
      if (lost === undefined || closing) return; // a journal that closes has no position either
      process.stderr.write('memory store lost: the module ends to open it again\n');
      process.exit(1);
    } catch {
      // The enrolment cannot be read: `doctor` reports it, and a new process would not read it either.
    } finally {
      checking = false;
    }
  };

  const handle = async ({ operation, token, message }: LocalCallV1): Promise<HookReplyV1 | MemoryHostStatus> => {
    if (operation === 'status') {
      if (host === undefined) throw new LocalRefusal('memory-opening');
      return host.status();
    }
    if (operation !== 'hook') throw new LocalRefusal('operation-unknown');
    const answer = opening.then((ready) => ready.handle({ operation, message, ...(token === undefined ? {} : { token }) }) as Promise<HookReplyV1>);
    taken.add(answer);
    const reply = await answer.finally(() => taken.delete(answer));
    if (reply.state === 'degraded') setImmediate(() => { void checkStore(); }); // after the reply has left
    return reply;
  };

  const server = await listenLocal({ socketPath: memorySocket, uid, handle });
  await beforeOpen?.();
  const stops: (() => Promise<void>)[] = [];
  open(await registerMemoryHost({
    stateDir, journalEntryId, screenText: createServiceScreen(stateDir),
    serviceOptions: ({ root, retentionDays }) => ({ recall: {
      retentionDays, screen: createRecallScreen(stateDir),
      track: () => readTrackSlice({ cwd: root, workspace: basename(root) }),
      lanes: () => readLanesSlice({ fleet: createLanePilot(), repoRoot: root }),
    } }),
    recall: ({ service, session, authority, readerFacts }) => service.recall(session, authority, readerFacts),
    transport: { mount: () => () => server.close() },
    lifecycle: { onStop: (stop) => { stops.push(stop); } },
  }));
  await checkStore();
  const timer = setInterval(() => { void checkStore(); }, STORE_CHECK_MS);
  return { close: async () => {
    closing = true;
    clearInterval(timer);
    await server.close(); // no new message from here
    await Promise.allSettled(taken);
    for (const stop of stops) await stop();
  } };
};

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void runLocalModule(() => startMemoryModule());
}
