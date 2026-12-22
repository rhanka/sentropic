// The memory process of the one local service: it joins the socket of the
// service, the journal, the recall and the text screen. It listens first, then
// opens the journal, then says ready, because loading a year of events can take
// longer than a hook waits: a text that arrives meanwhile is written in order.
import { existsSync, realpathSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { journalEntryId } from '../memory/journal-reader.js';
import type { RecallOptions } from '../memory/recall-view.js';
import { createLanePilot } from '../workstation/lane-pilot/index.js';
import type { LocalCallV1 } from '../workstation/local/frame.js';
import { type LocalModuleOpening, runLocalModule } from '../workstation/local/module-process.js';
import { localServicePaths } from '../workstation/local/paths.js';
import { listenLocal, LocalRefusal } from '../workstation/local/server.js';
import { createScreen, createServiceScreen } from './hook/screen.js';
import type { MemoryHost, MemoryHostStatus } from './host-contract.js';
import { registerMemoryHost } from './host.js';
import { readLanesSlice } from './lanes-slice.js';
import { readTrackSlice } from './track-slice.js';
import type { HookMessageV1, HookReplyV1 } from './wire.js';

const STORE_CHECK_MS = 30_000;
/** Of the 9 s that a module has to close: the rest is for the journals. */
const DRAIN_TIMEOUT_MS = 5_000;

/** The screen of the recall. The private list is read again for each text: a new name applies at once. */
export const createRecallScreen = (stateDir: string): NonNullable<RecallOptions['screen']> => (text) => createScreen(stateDir)(text);

/** A workspace that recorded and has no position any more: its SQLite process ended, and the journal never reopens by itself. */
export const findLostStore = (status: MemoryHostStatus, opened: Set<string>): string | undefined => {
  for (const { workspaceId, recording, position, clients } of status.workspaces) {
    if (position !== null) opened.add(workspaceId);
    else if (recording && (opened.has(workspaceId) || clients.some(({ recordedSinceStart }) => recordedSinceStart > 0))) return workspaceId;
  }
  return undefined;
};

export interface MemoryModuleOptions extends Partial<LocalModuleOpening> {
  /** Runs once the socket answers and before the journal opens. */
  readonly beforeOpen?: () => Promise<void>;
}

export const startMemoryModule = async ({ holds, beforeOpen }: MemoryModuleOptions = {}): Promise<{ close(): Promise<void> }> => {
  const uid = process.getuid?.() ?? -1;
  const { memorySocket, memoryStateDir: stateDir } = localServicePaths(process.env, uid);
  let host: MemoryHost | undefined;
  let open!: (host: MemoryHost) => void;
  const opening = new Promise<MemoryHost>((resolve) => { open = (ready) => { host = ready; resolve(ready); }; });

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

  /** The texts accepted and not written yet: a stop waits longer for them, but not for a recall or a status. */
  let waiting = 0;
  const handle = async ({ operation, token, message }: LocalCallV1): Promise<HookReplyV1 | MemoryHostStatus> => {
    if (operation === 'status') {
      if (host === undefined) throw new LocalRefusal('memory-opening');
      return host.status();
    }
    if (operation !== 'hook') throw new LocalRefusal('operation-unknown');
    const texts = typeof (message as Partial<HookMessageV1> | undefined)?.text === 'string' ? 1 : 0;
    waiting += texts;
    try {
      const reply = await (await opening).handle({ operation, message, ...(token === undefined ? {} : { token }) }) as HookReplyV1;
      if (reply.state === 'degraded') setImmediate(() => { void checkStore(); }); // after the reply has left
      return reply;
    } finally {
      waiting -= texts;
    }
  };

  holds?.(() => waiting); // before the first call can come
  const server = await listenLocal({ socketPath: memorySocket, uid, handle, drainTimeoutMs: DRAIN_TIMEOUT_MS });
  await beforeOpen?.();
  const stops: (() => Promise<void>)[] = [];
  open(await registerMemoryHost({
    stateDir, journalEntryId, screenText: createServiceScreen(stateDir),
    serviceOptions: ({ root, retentionDays }) => ({ recall: {
      retentionDays, screen: createRecallScreen(stateDir),
      track: () => readTrackSlice({ cwd: root, workspace: basename(root) }),
      lanes: () => readLanesSlice({ fleet: createLanePilot(), repoRoot: root }),
    } }),
    recall: ({ service, session, authority, readerFacts, signal }) => service.recall(session, authority, readerFacts, signal),
    transport: { mount: () => () => server.close() },
    lifecycle: { onStop: (stop) => { stops.push(stop); } },
  }));
  await checkStore();
  const timer = setInterval(() => { void checkStore(); }, STORE_CHECK_MS);
  return { close: async () => {
    closing = true;
    clearInterval(timer);
    await server.close(); // also waits for the messages already accepted, whose hook may be gone
    for (const stop of stops) await stop();
  } };
};

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void runLocalModule(({ holds }) => startMemoryModule({ holds }));
}
