import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { findClaudeSession } from '../../src/workstation/conversation/claude-session.js';
import { runRemoteControlVerb, runRemoteControlVerbAsync } from '../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { readShareOptIn } from '../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import type { TerminalControlPort } from '../../src/workstation/local/h2a/runtime/remote-agent/terminal-input.js';
import { disableRemoteModule } from '../../src/workstation/local/remote-module.js';
import { automaticStartEnabled } from '../../src/workstation/local/remote-setting.js';
import { nativeCatalogueSid } from '../../src/workstation/local/h2a/runtime/remote-agent/wire-ids.js';
import { shared, until } from './conversation/broker.js';
import { liveProof, SESSION, user } from './conversation/fixtures.js';

const { cards, answers: [{ record: tap }] } =
  JSON.parse(readFileSync(new URL('../fixtures/ANSWER-EXAMPLES.json', import.meta.url), 'utf8'));

/** An automatic worker reads the share of an earlier run, and the session asks for a permission. */
async function cameBack(returned: 'same' | 'moved' | 'renamed' = 'same') {
  let epoch = 6;
  const validate = vi.fn(async () => true);
  const release = vi.fn();
  const port: TerminalControlPort = {
    acquire: async (id, controllerId) => ({ granted: true,
      lease: { role: 'controller', generation: 'g1', incarnation: 'i1', id, controllerId, epoch: ++epoch } }),
    state: async () => ({ ...native, holderKind: 'remote', controllerEpoch: epoch, controlled: true }),
    validateRemoteOperation: validate, release, write: vi.fn(), close: vi.fn(), resize: vi.fn(), stopIfIncarnation: vi.fn(),
  };
  const { broker, sid, native, claude, catalogue, client, runner, root, where, readNativeInventory, revision } =
    await shared(true, 'demo', () => 100_000 + Math.floor(performance.now()), undefined, port, returned);
  if (returned === 'renamed') expect(readShareOptIn({ ...where, sid })?.priorSids).toEqual([nativeCatalogueSid('old')]);
  const at = Date.now();
  claude.append(user('u2', 'go', { promptId: 'prompt-1' }));
  claude.setSession({ status: 'waiting', statusUpdatedAt: at, waitingFor: 'permission prompt' });
  const live = join(claude.env.HOME, '.config', 'sentropic', 'live-text');
  const base = join(live, SESSION);
  const answer = `${base}.${tap.requestId}.answer`;
  const taken = `${base}.${tap.requestId}.taken`;
  const refresh = () => {
    writeFileSync(base + '.part', JSON.stringify({ ...cards.bash.ask, ...liveProof(claude), session: SESSION, since: at, at: Date.now() }),
      { mode: 0o600 });
    renameSync(base + '.part', base + '.ask');
  };
  const events = (ch: number) => broker.of('sx.event').filter(event => event.ch === ch).map(event => event.payload.data);
  const receipts = (ch: number) => events(ch).filter(event => event.status === 'delivery').map(event => event.metadata);
  const offers = (ch: number) => events(ch).filter(event => event.status === 'approval_required').map(event => event.metadata);
  let previousMarker = '';
  async function card(ch: number) {
    broker.say({ t: 'x-sx-watch', ch, sid, producer: null, afterCliSeq: 0, receivedThroughSeq: 0, receivedThroughBytes: 0,
      sendLimitSeq: 8, sendLimitBytes: 131_072 });
    // The reader creates .want before writing the grant. A new share also
    // needs its own marker while the previous reader is closing.
    let marker = '';
    await until(() => {
      try { marker = readFileSync(base + '.want', 'utf8'); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
      }
      return marker !== previousMarker && /^[a-f0-9]{64}\?$/.test(marker);
    });
    previousMarker = marker;
    refresh();
    await until(() => offers(ch).length > 0);
    return offers(ch)[0];
  }
  async function control(ch: number) {
    broker.say({ ch, sid, generation: 'g1', incarnation: 'i1', t: 'term.ctl', action: 'acquire', leaseExpiresAtMs: Date.now() + 60_000 });
    await until(() => broker.of('term.ctl.state').some(record => record.ch === ch && record.state === 'granted'));
  }
  /** The page acknowledges what it received. Without this, nothing leaves after eight events. */
  function acknowledge(ch: number) {
    const sizes = broker.heard.filter(({ record }) => record.t === 'sx.event' && record.ch === ch).map(({ body }) => body.length);
    const bytes = sizes.reduce((sum, size) => sum + size, 0);
    broker.say({ t: 'x-sx-watch', ch, sid, producer: null, afterCliSeq: 0, receivedThroughSeq: sizes.length, receivedThroughBytes: bytes,
      sendLimitSeq: sizes.length + 8, sendLimitBytes: bytes + 131_072 });
  }
  async function send(ch: number, held: number) {
    const before = receipts(ch).length;
    acknowledge(ch);
    refresh();
    broker.say({ ...tap, ch, sid, epoch: held, grantExpiresAtMs: Date.now() + 60_000 });
    await until(() => existsSync(answer) || receipts(ch).length > before);
  }
  /** The person shares the session again with its conversation. The site opens it on channel 3. */
  async function agree() {
    const on = await runRemoteControlVerbAsync('on', { root, ...where, session: 'demo', isInteractive: true, confirm: 'on', liveChat: true,
      askConversation: async () => 'accepted', readNativeInventory, findConversation: pid => findClaudeSession(pid, claude) });
    expect(on.ok).toBe(true);
    const current = () => catalogue.getProjection()?.rows[0]?.shareRevision;
    await until(() => !!current() && current() !== revision);
    broker.say({ t: 'term.open', ch: 3, sid, mode: 'observe', afterSeq: null, receivedSegBytes: 0, shareRevision: current() });
    await until(() => broker.of('term.opened').some(record => record.ch === 3));
  }
  return { broker, sid, client, runner: runner!, root, where, live, answer, taken, validate, release,
    refresh, events, receipts, offers, card, control, send, agree };
}

it.each(['same', 'moved', 'renamed'] as const)(
  'a session back by itself is read only until a new agreement and a live control (%s terminal)', async returned => {
    const { broker, answer, taken, validate, events, receipts, card, control, send, agree } = await cameBack(returned);
    // Reading came back with the share. The card says that no answer can be given, and a tap changes nothing.
    const first = await card(2);
    await control(2);
    await send(2, 7);
    expect(existsSync(answer)).toBe(false);
    expect(receipts(2)).toEqual([{ requestId: tap.requestId, disposition: 'refused', reason: 'control-lost' }]);
    expect(validate).not.toHaveBeenCalled();
    expect(first).toMatchObject({ toolName: 'Bash' });
    expect(first).not.toHaveProperty('requestId');
    expect(events(2)[0].metadata).toMatchObject({ completePermissionContext: 'unavailable', permissionResponse: 'unavailable' });

    await agree();
    expect((await card(3)).requestId).toBe(tap.requestId);
    // The control taken under the earlier share cannot answer here and ends with it.
    await send(3, 7);
    expect(existsSync(answer)).toBe(false);
    expect(receipts(3)).toMatchObject([{ disposition: 'refused', reason: 'control-lost' }]);
    await until(() => broker.of('term.ctl.state').some(record => record.epoch === 7 && record.state !== 'granted'));
    await control(3);
    await send(3, 8);
    expect(JSON.parse(readFileSync(answer, 'utf8'))).toMatchObject({ id: tap.requestId, decision: 'allow' });
    renameSync(answer, taken);
    await until(() => receipts(3).length === 2);
    expect(receipts(3)[1]).toEqual({ requestId: tap.requestId, disposition: 'applied', reason: 'taken' });
    expect(validate).toHaveBeenCalled();
  });

it.each(['answers.off', 'down', 'kill', 'disable'])('%s takes back a pending answer and stops only what it says', async stop => {
  const { broker, sid, client, runner, root, where, live, answer, taken, release, refresh, offers, card, control, send, agree } =
    await cameBack();
  await agree();
  expect((await card(3)).requestId).toBe(tap.requestId);
  await control(3);
  await send(3, 7);
  expect(existsSync(answer)).toBe(true);
  const shown = offers(3).length;
  const published = performance.now();
  if (stop === 'answers.off') writeFileSync(join(live, stop), '');
  // The service first ends its own worker, as for any module.
  else if (stop === 'disable') await disableRemoteModule(where.env, async () => { await runner.drain('SIGTERM'); });
  // Typed in another terminal. The worker reads the stores and is not even asked to stop.
  else runRemoteControlVerb(stop, { root, ...where, confirm: stop, isInteractive: true });
  await until(() => !existsSync(answer));
  expect(existsSync(taken)).toBe(false);
  // Without a stop, the answer goes back after 2 s.
  expect(performance.now() - published).toBeLessThan(1_500);

  const kept = stop === 'answers.off';
  await until(() => (client.getState() === 'ready') === kept);
  expect(automaticStartEnabled(where.env)).toBe(kept);
  expect(!!readShareOptIn({ ...where, sid })).toBe(kept);
  expect(release).toHaveBeenCalledTimes(kept ? 0 : 1);
  if (!kept) return;
  refresh();
  // The request comes again without its choices. The answer can go back before that.
  await until(() => offers(3).length > shown);
  expect(offers(3).at(-1)).toMatchObject({ toolName: 'Bash' });
  expect(offers(3).at(-1)).not.toHaveProperty('requestId');
  expect(broker.of('term.ctl.state').at(-1)).toMatchObject({ epoch: 7, state: 'granted' });
});
