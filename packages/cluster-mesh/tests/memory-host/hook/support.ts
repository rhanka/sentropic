// A synthetic workstation: one enrolled folder, one that is not, and a service
// that only records what reaches it. No text here comes from a real session.
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { answerHook, type HookHost } from '../../../src/memory-host/hook/index.js';
import type { HookMessageV1, HookReplyV1 } from '../../../src/memory-host/wire.js';

export const CLIS = ['claude', 'codex', 'muse', 'vibe', 'agy', 'opencode'] as const;
export const RECORDED: HookReplyV1 = { schemaVersion: 'sentropic.memory-hook-reply/v1', state: 'recorded' };
export const NOTHING: HookReplyV1 = { schemaVersion: 'sentropic.memory-hook-reply/v1', state: 'duplicate', reason: 'memory-nothing-to-record' };
/** What the model reads when no block came. */
export const NOT_EMPTY = 'The memory of earlier sessions could not be read now. Do not conclude that it is empty.';
export const withBlock = (block: string): HookReplyV1 => ({ ...NOTHING, block });

export const putPrivate = (file: string, text: string): void => {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, text, { mode: 0o600 });
  chmodSync(file, 0o600);
};
export const makeRepository = (folder: string): string => {
  mkdirSync(join(folder, '.git'), { recursive: true });
  return folder;
};

export interface Workstation {
  readonly home: string; readonly stateDir: string; readonly enrolled: string; readonly other: string;
  readonly sent: { readonly token: unknown; readonly message: HookMessageV1 }[];
  /** What the service answers. By default it records a text, and gives a block when asked. */
  answer: (message: HookMessageV1) => Promise<unknown>;
  /** What `control.sock` says of the memory module. */
  state: string;
  cause: string | undefined;
  degraded: boolean;
  readonly controls: string[];
  readonly call: HookHost['call'];
  run(cli: string, payload: unknown, env?: Record<string, string>, host?: Partial<HookHost>): Promise<string>;
  readonly moments: () => readonly string[];
  remove(): void;
}

export const createWorkstation = (): Workstation => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'memory-hook-')));
  const stateDir = join(home, 'state', 'memory');
  const enrolled = makeRepository(join(home, 'enrolled'));
  const other = makeRepository(join(home, 'client-work'));
  const at = '2026-12-21T12:00:00.000Z';
  const clients = CLIS.map((cli) => {
    putPrivate(join(stateDir, 'workspaces', 'ws-test', 'tokens', cli), `token-of-${cli}`);
    return { cli, kid: `kid-${cli}`, tokenSha256: createHash('sha256').update(`token-of-${cli}`).digest('hex'), mandate: {}, issuedAt: at, expiresAt: '2027-12-21T12:00:00.000Z' };
  });
  putPrivate(join(stateDir, 'enrolment.json'), JSON.stringify({ schemaVersion: 'sentropic.memory-enrolment/v1', workspaces: [{
    workspaceId: 'ws-test', root: enrolled, retentionDays: 365, decisions: [{ id: 'd1', enrolled: true, at, reasonRef: 'test' }],
    lifecycleMandate: {}, trust: { bundle: {}, revocations: [] }, clients }] }));
  const controls: string[] = [];
  const sent: { token: unknown; message: HookMessageV1 }[] = [];
  const station: Workstation = {
    home, stateDir, enrolled, other, sent, controls, state: 'running', cause: undefined, degraded: false,
    answer: async ({ moment }) => (moment === 'start' || moment === 'compacted' ? withBlock('Data recalled.') : moment === 'end' ? NOTHING : RECORDED),
    call: async (socket, call) => {
      if (socket === 'control') {
        controls.push(call.operation);
        return { schemaVersion: 'sentropic.local-status/v1', pid: 1, startedAt: '', modules: { memory: { state: station.state, reason: station.cause, degraded: station.degraded, enabled: true } } };
      }
      const message = call.message as HookMessageV1;
      sent.push({ token: call.token, message });
      return station.answer(message);
    },
    run: (cli, payload, env = {}, host = {}) => answerHook(
      { cli, input: typeof payload === 'string' ? payload : JSON.stringify(payload), env }, { stateDir, call: station.call, ...host }),
    moments: () => sent.map(({ message }) => message.moment),
    remove: () => rmSync(home, { recursive: true, force: true }),
  };
  return station;
};
