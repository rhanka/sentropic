import { createHash } from 'node:crypto';
import { statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, vi } from 'vitest';
import type { PhoneArgs, PhoneCode, PhoneOp, PhoneReply, PhoneValue } from '../../src/trunk/index.js';
import * as presence from '../../src/workstation/local/h2a/runtime/local-files/presence.js';
import { createPhoneDesk, type PhoneLink } from '../../src/workstation/local/h2a/runtime/remote-agent/phone.js';
import { readShareAllowlist } from '../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { pairingScope } from '../../src/workstation/local/h2a/runtime/remote-agent/up-runner.js';
import { nativeCatalogueSid as sid } from '../../src/workstation/local/h2a/runtime/remote-agent/wire-ids.js';
import { webauthnFixture, type Ceremony } from '../identity/webauthn-fixture.js';
import { pairedBox, SITE } from '../workstation/fixtures/auto-start.js';

export const terminal = (id: string, more = {}) => ({ id, generation: `g-${id}`, incarnation: `i-${id}`, status: 'running' as const,
  socketPath: '/nowhere', pid: process.pid, startedAt: 10, cliHost: id.startsWith('claude') ? 'claude' as const : 'codex' as const, ...more });
export const named = (id: string, name: string, more = {}) => ({ sessionId: `p-${id}`, instance: `agent:${id}`, heartbeatAt: new Date().toISOString(),
  startedAt: new Date().toISOString(), state: 'live', host: 'claude', name, launchContext: { nativePty: { session: id } }, ...more });
export const order = (value: PhoneValue<'list'>, pick: string) => JSON.stringify(['remote.share.v1', SITE.origin, new URL(SITE.origin).hostname,
  value.scope, value.stamp, value.nonce, value.id, 'masked-history-v3', pick, value.rows.filter(row => pick === 'all' ? row[5] : row[0] === pick)]);

/** A paired workstation in automatic mode, with disposable sessions. Nothing leaves the process. */
export async function phoneDesk(ids = ['a', 'claude-c']) {
  const box = pairedBox();
  const message = await box.enable();
  const path = join(box.base, 'transcript.jsonl');
  writeFileSync(path, 'fixture\n', { mode: 0o600 });
  const { dev, ino } = statSync(path);
  const state = { code: /code: ([A-Z2-9]{10})/.exec(message)![1]!, boot: 1_000 as number | null, rows: ids.map(id => terminal(id)), complete: true,
    conversation: 'one', revoked: new Set<string>(), serving: true, refusal: undefined as PhoneCode | undefined, open: true,
    presences: [] as ReturnType<typeof named>[], closed: [] as string[], during: (() => undefined) as () => unknown, timers: new Set<() => void>() };
  vi.spyOn(presence, 'listPresenceWithDiagnostics').mockImplementation(() => ({ sessions: state.presences, diagnostics: [] }) as never);
  const options = { ...box, origin: SITE.origin, scope: pairingScope({ ...box.record, endpoint: SITE.endpoint }),
    readNativeInventory: async () => { await state.during(); return { complete: state.complete, sessions: [...state.rows] }; },
    findConversation: async (pid: number) => ({ pid, procStart: '1', sessionId: state.conversation, cwd: box.root, transcript: { path, dev, ino }, status: 'idle' }),
    revoked: (owner: { id: string }) => state.revoked.has(owner.id), serving: () => state.serving, bootNowMs: () => state.boot,
    revokeSession: (id: string) => state.closed.push(id),
    clock: { setTimeout(run: () => void) { state.timers.add(run); return run; }, clearTimeout(run: unknown) { state.timers.delete(run as () => void); } } };
  const desk = createPhoneDesk(options);
  function link() {
    const sent: PhoneReply[] = [], conn = {};
    const port: PhoneLink = { conn, refusal: () => state.refusal,
      send(body, current) { if (!state.open || (current && !current())) return false; sent.push(body); return true; } };
    return { sent, port, ask: async (op: string, args: unknown): Promise<PhoneReply | undefined> => { const before = sent.length;
      await desk(port, { op, args }); expect(sent.length - before).toBeLessThan(2); return sent[before]; } };
  }
  const first = link();
  async function value<O extends PhoneOp>(op: O, args: PhoneArgs<O>, from = first): Promise<PhoneValue<O>> {
    const reply = await from.ask(op, args);
    expect(reply).toHaveProperty('value');
    return (reply as { value: PhoneValue<O> }).value;
  }
  const rp = new URL(SITE.origin).hostname;
  const created = (nonce: string, device = webauthnFixture(), ceremony: Ceremony = {}) => {
    const { id, response } = device.registration(nonce, rp, SITE.origin, ceremony);
    return { nonce, id, client: response.clientDataJSON, attestation: response.attestationObject };
  };
  async function authorize(device = webauthnFixture(), ceremony: Ceremony = {}) {
    const { nonce } = await value('begin', { code: state.code });
    return { device, ...await value('allow', created(nonce, device, ceremony)) };
  }
  function signed(list: PhoneValue<'list'>, device: ReturnType<typeof webauthnFixture>, pick = 'all', counter = 0, flags = 5): PhoneArgs<'share'> {
    const { id, response } = device.assertion(createHash('sha256').update(order(list, pick)).digest('base64url'), counter, true, rp, SITE.origin, { flags });
    return { nonce: list.nonce, pick, id, client: response.clientDataJSON, auth: response.authenticatorData, signature: response.signature, user: null };
  }
  const list = (from = first) => value('list', {}, from);
  const shared = () => { const read = readShareAllowlist(box); if (!read.ok) throw new Error(read.message); return read.file; };
  const grants = () => shared().entries.map(entry => [entry.sid, entry.shareRevision]);
  return { box, state, options, desk, link, first, value, created, authorize, signed, list, shared, grants };
}
export { sid };
