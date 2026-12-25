import { statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, vi } from 'vitest';
import { runRemoteControlVerbAsync } from '../../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { readShareOptIn } from '../../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { enableRemoteControlServing } from '../../../src/workstation/local/h2a/runtime/remote-agent/serving-state.js';
import { pairingScope } from '../../../src/workstation/local/h2a/runtime/remote-agent/up-runner.js';
import { nativeCatalogueSid } from '../../../src/workstation/local/h2a/runtime/remote-agent/wire-ids.js';
import { epoch, pairedBox } from './auto-start.js';

export async function session(scope = 'terminal', armed = true) {
  const box = pairedBox();
  if (armed) await box.enable();
  else enableRemoteControlServing(box.root, epoch, pairingScope({ ...box.record, endpoint: 'wss://remote.example.invalid/trunk/v1' }));
  const path = join(box.base, 'only-the-fixture.jsonl');
  writeFileSync(path, 'private fixture\n', { mode: 0o600 });
  const { dev, ino } = statSync(path);
  const first = { id: 'chosen', pid: 214, generation: '1', incarnation: 'one', status: 'running' as const,
    startedAt: 10, socketPath: 'local' };
  const next = { ...first, pid: 324, generation: '2', startedAt: 13, incarnation: 'two' };
  const sid = nativeCatalogueSid(first.id);
  const grant = () => readShareOptIn({ ...box, sid });
  const source = (pid: number) => ({ pid, procStart: String(pid * 3), sessionId: 'claude-original', cwd: box.root,
    transcript: { path, dev, ino }, status: 'idle' });
  const on = await runRemoteControlVerbAsync('on', { ...box, isInteractive: true, confirm: 'on', session: first.id,
    liveChat: scope !== 'terminal', askConversation: async () => scope === 'history' ? 'accepted' : 'no-terminal',
    readNativeInventory: async () => ({ complete: true, sessions: [first] }), findConversation: async pid => source(pid) });
  expect(on.ok).toBe(true);
  const before = grant()!;
  expect(before.claudeProof).toMatch(/^[a-f0-9]{64}$/);
  const inventory = { complete: true, sessions: [next, { ...first, id: 'unshared', pid: 456 }] };
  const find = vi.fn(async (pid: number) => pid === 456 ? { ...source(pid), sessionId: 'unrelated' } : source(pid));
  const options = { ...box, find, current: () => true, aliases: () => [], revoked: () => false, read: async () => inventory };
  return { box, sid, first, next, grant, before, inventory, source, options };
}
