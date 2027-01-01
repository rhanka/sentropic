// A workstation as cluster-mesh runs it: its private record, its list of sessions and its trunk client, linked to
// a real broker and to a mounted page. Only the terminals are invented: each is a process that sleeps.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createPublicKey } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { createCatalogueProjector, createStaticTrunkContractProvider, generateNodeKey, nativeCatalogueSid, resolveExclusionsDir,
  setShareOptIn, TrunkClient } from '#cluster-mesh/workstation';
import type { BrokerAudit } from '../../../src/audit/broker.ts';
import type { BrowserFrame } from '../../../src/broker/protocol.ts';
import { FrameDecoder } from '../../../src/server/jcs-wire.ts';
import { createTrunkAdapter } from '../../../src/server/trunk-v1.ts';
import { mountRemote } from '../../../src/ui/catalogue/index.ts';
import { approvedKey } from '../approved-key.ts';
import { controlledPages } from '../broker/controlled-pages.ts';
import { attachment } from '../broker/scenario.ts';
import { browserFixture, button } from '../ui/browser.ts';

type Fields = Record<string, unknown>;
export function portfolioDesk(t: TestContext, beforePoll?: (poll: number) => Promise<void>) {
  const h = controlledPages();
  const base = mkdtempSync(join(process.cwd(), '.workstation-'));
  const [root, configDir] = ['root', 'config'].map(name => join(base, name)) as [string, string];
  for (const folder of [root, configDir]) mkdirSync(folder, { mode: 0o700 });
  const box = { root, configDir, env: { HOME: base, XDG_CONFIG_HOME: configDir, XDG_RUNTIME_DIR: base, H2A_REMOTE_CONTROL: '1' } };
  const key = generateNodeKey({ configDir, env: box.env });
  const publicKey = createPublicKey(key.publicKeyPem);
  const [sessions, presences, stops]: [Fields[], Fields[], (() => void)[]] = [[], [], []];
  let polls = 0;
  const catalogue = createCatalogueProjector({ ...box, pollIntervalMs: 20, coalesceWindowMs: 5, findConversation: async () => null,
    readNativeInventory: async () => {
      await beforePoll?.(++polls);
      return { complete: true, sessions: [...sessions] };
    }, readPresences: () => [...presences] });
  /** What a wrong or a full workstation says in its rows, instead of what its list holds. */
  const says = { row: (row: Fields): Fields => row };
  const { meshId, tenantId, userId, enrolmentRef } = attachment;
  const [endpoint, deadline] = ['wss://remote.example.test/trunk/v1', h.clock.now() + 24 * 60 * 60_000];
  const adapter = createTrunkAdapter({
    meshId, tenantId, userId, endpoint, publicKey, v1ExpiresAtMs: deadline, clock: h.clock, barrierComplete: () => true,
    lookup: approvedKey({ nodeId: key.nodeId, enrollmentRef: enrolmentRef, publicKey }), audit: { record() {} } as unknown as BrokerAudit,
    authority: () => ({ brokerGeneration: 1, bootId: 'boot', stateGeneration: 1, trunkId: '', authorityExpiresAtMs: deadline }),
  });
  adapter.install({ onAdmitted: (scope, socket, mayOperate) => h.broker.connectTrunk(scope, socket, mayOperate) }, '/trunk/v1');
  /** What each side said on the link, and what reached the page, in order. */
  const [sent, received, shown]: [Fields[], Fields[], BrowserFrame[]] = [[], [], []];
  const trunk = new TrunkClient({
    ...box, random: () => 0.5, contract: createStaticTrunkContractProvider(), nodeKeyOptions: { configDir, env: box.env },
    clock: { now: h.clock.now, setTimeout: (run: () => void, ms: number) => h.clock.schedule(ms, run),
      clearTimeout: (cancel?: () => void) => { cancel?.(); } },
    enrolment: { meshId, tenantId, endpoint, enrolmentRef, nodeId: key.nodeId },
    authorityStore: { configDir, env: box.env, readBootMs: () => h.clock.now() },
    catalogue: { ...catalogue, startWatch: (emit: (list: { rows: Fields[] }) => void, ...rest: unknown[]) =>
      catalogue.startWatch((list: { rows: Fields[] }) => emit({ ...list, rows: list.rows.map(row => says.row(row)) }), ...rest) },
    connector: { open(_endpoint: string, handlers: { onMessage(frame: Uint8Array): void; onClose(reason?: string): void }) {
      let [receive, lost, open] = [(_frame: Uint8Array) => {}, () => {}, true];
      const line = (deliver: (frame: Uint8Array) => void, seen: Fields[], decoder = new FrameDecoder()) => (frame: Uint8Array) => {
        setImmediate(() => { if (open) deliver(frame); });
        return seen.push(...decoder.push(frame) as Fields[]) > 0;
      };
      const headers = { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' };
      assert.ok(adapter.dial(new Request('https://remote.example.test/trunk/v1', { headers }), {
        write: line(frame => handlers.onMessage(frame), received), flush: () => Promise.resolve(),
        close: () => { if (open) { open = false; handlers.onClose('closed'); } },
        onMessage: listener => { receive = listener; }, onClose: listener => { lost = listener; },
      }));
      return { send: line(frame => receive(frame), sent), close() { if (open) { open = false; lost(); } } };
    } },
  });
  const fixture = browserFixture();
  t.after(async () => {
    for (const stop of stops.reverse()) stop();
    await fixture.window.happyDOM.close();
    rmSync(base, { recursive: true, force: true });
  });
  return {
    says, h, catalogue, sent, received, shown, nodeId: key.nodeId as string, root: fixture.root, folder: (name: string) => join(base, 'work', name),
    /** The rows of the last whole list that reached the page. */
    rows() {
      const end = shown.findLast(frame => frame.t === 'cat.snapshot.end');
      return shown.flatMap(frame => frame.t === 'cat.snapshot.part' && frame.snapId === end?.snapId ? frame.rows : []);
    },
    shows(label: string) { try { return !!button(fixture.root, label); } catch { return false; } },
    /** A process in this folder; with a conversation, its tool writes the same record as Claude Code. */
    process(folder: string, sessionId?: string) {
      for (const path of [folder, join(base, '.claude/sessions')]) mkdirSync(path, { recursive: true });
      const child = spawn('sleep', ['600'], { cwd: folder, env: { PATH: process.env.PATH }, stdio: 'ignore' });
      stops.push(() => { child.kill('SIGKILL'); });
      const procStart = readFileSync(`/proc/${child.pid}/stat`, 'utf8').split(') ')[1]!.split(' ')[19];
      const own = { pid: child.pid, procStart, sessionId, cwd: folder, status: 'idle' };
      if (sessionId) writeFileSync(join(base, '.claude/sessions', `${child.pid}.json`), JSON.stringify(own));
      return child.pid!;
    },
    /** A shared terminal; returns its identifier in the list. */
    share(id: string, name: string, cliHost: 'claude' | 'codex', pid: number): string {
      const [sid, at] = [nativeCatalogueSid(id), new Date().toISOString()];
      sessions.push({ id, generation: 'g1', incarnation: 'i1', pid, status: 'running', socketPath: '/invented.sock', cliHost });
      presences.push({ sessionId: `presence-${id}`, instance: `instance-${id}`, host: cliHost, name, state: 'live', startedAt: at,
        heartbeatAt: at, interests: { scopes: [], negotiations: [] }, subscribedTopics: [], launchContext: { nativePty: { session: id } } });
      assert.equal(setShareOptIn({ ...box, sid, hostGeneration: 'g1', incarnation: 'i1' }).ok, true);
      return sid;
    },
    finish(id: string) {
      const index = sessions.findIndex(session => session.id === id);
      assert.ok(index >= 0);
      sessions.splice(index, 1);
      const presence = presences.findIndex(row => row.sessionId === `presence-${id}`);
      if (presence >= 0) presences.splice(presence, 1);
    },
    /** The record as the owner's command leaves it: a new file in place of the old one. */
    save(record: unknown) {
      const path = join(resolveExclusionsDir(box), 'portfolios.json');
      writeFileSync(path + '.next', JSON.stringify(record), { mode: 0o600 });
      renameSync(path + '.next', path);
    },
    /** The workstation dials, and the page spends and gives back its credit as in a browser. */
    start() {
      const app = mountRemote(fixture.root, { terminal: fixture.terminal, fetchImpl: async () => new Response(null, { status: 404 }),
        connect(handlers) {
          setImmediate(() => handlers.open());
          const link = h.broker.connectBrowser(h.session, { flush: () => Promise.resolve(), close: () => handlers.close(), write(frame) {
            setImmediate(() => handlers.frame(frame, Buffer.byteLength(JSON.stringify(frame))));
            return shown.push(frame) > 0;
          } })!;
          return { send(record) { link.receive(record); return true; }, close: () => link.disconnect() };
        } });
      stops.push(() => { app.dispose(); trunk.stop('test'); });
      trunk.start();
    },
    /** The list of the workstation runs on real time, the link and the site on the time of the test. */
    async until(what: string, done: () => boolean) {
      for (let i = 0; i < 1000 && !done(); i++) { h.clock.advance(5); await new Promise(turn => { setTimeout(turn, 5); }); }
      assert.ok(done(), what);
    },
  };
}
