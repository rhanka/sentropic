// A synthetic workstation: one enrolled folder, one that is not, and a service
// that only records what reaches it. No text here comes from a real session.
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { answerHook, type HookHost, type MemoryCall } from '../../../src/memory-host/hook/index.js';
import type { HookMessageV1, HookReplyV1 } from '../../../src/memory-host/wire.js';

export const CLIS = ['claude', 'codex', 'muse', 'vibe', 'agy', 'opencode'] as const;
export const RECORDED: HookReplyV1 = { schemaVersion: 'sentropic.memory-hook-reply/v1', state: 'recorded' };
export const NOTHING: HookReplyV1 = { schemaVersion: 'sentropic.memory-hook-reply/v1', state: 'duplicate', reason: 'memory-nothing-to-record' };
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
  answer: (message: HookMessageV1) => Promise<unknown>;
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
    return { cli, kid: 'kid', tokenSha256: createHash('sha256').update(`token-of-${cli}`).digest('hex'), mandate: {}, issuedAt: at, expiresAt: '2027-12-21T12:00:00.000Z' };
  });
  putPrivate(join(stateDir, 'enrolment.json'), JSON.stringify({ schemaVersion: 'sentropic.memory-enrolment/v1', workspaces: [{
    workspaceId: 'ws-test', root: enrolled, retentionDays: 365, decisions: [{ id: 'd1', enrolled: true, at, reasonRef: 'test' }],
    lifecycleMandate: {}, trust: { bundle: {}, revocations: [] }, clients }] }));
  const sent: { token: unknown; message: HookMessageV1 }[] = [];
  const station: Workstation = {
    home, stateDir, enrolled, other, sent,
    answer: async (message) => (message.text === undefined ? NOTHING : RECORDED),
    run: (cli, payload, env = {}, host = {}) => answerHook(
      { cli, input: typeof payload === 'string' ? payload : JSON.stringify(payload), env },
      { stateDir, call: async (_socket: 'memory', call: MemoryCall) => {
        const message = call.message as HookMessageV1;
        sent.push({ token: call.token, message });
        return station.answer(message);
      }, ...host }),
    moments: () => sent.map(({ message }) => message.moment),
    remove: () => rmSync(home, { recursive: true, force: true }),
  };
  return station;
};
