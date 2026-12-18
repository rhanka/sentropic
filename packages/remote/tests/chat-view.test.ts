import assert from 'node:assert/strict';
import test from 'node:test';
import { attachment, controlled, scenario, terminal } from './fixtures/broker/scenario.ts';

const owner = { ...attachment, siteSessionId: 'session', expiresAt: 60_000 };

test('only the broker stamps the browser frame and binds the exact authorized socket', async (t) => {
  const s = scenario(t);
  const node = s.node();
  const tab = await s.browser();
  node.catalogue();
  tab.open(8);
  const ch = node.socket.last('term.open').ch;
  const forged = 'f'.repeat(32);
  const opened = {
    t: 'term.opened' as const, ch, ...terminal, status: 'running', latestSeq: 0, gap: false,
    modePrefix: '', controllerEpoch: 0, holderKind: 'none' as const, chatViewRef: forged,
    nodeId: 'other', size: { cols: 80, rows: 24, extra: 'private' }, extra: 'private',
  };
  node.receive(opened);
  const frame = tab.socket.last('term.opened');
  const ref = frame.chatViewRef;
  assert.match(ref, /^[a-zA-Z0-9_-]{32}$/);
  assert.doesNotMatch(JSON.stringify(frame), /private|other/);
  const resolve = s.service.resolveChatView;
  assert.equal(resolve(owner, forged), undefined);
  assert.equal(resolve(owner, terminal.sid), undefined);
  assert.equal(resolve(owner, ref, 'other'), undefined);
  for (const key of ['siteSessionId', 'meshId', 'tenantId', 'userId']) {
    assert.equal(resolve({ ...owner, [key]: 'other' }, ref), undefined);
  }
  assert.equal(resolve({ ...owner, expiresAt: 0 }, ref), undefined);
  const view = resolve(owner, ref, terminal.sid);
  assert.equal(view?.ch, 8);
  assert.equal(view?.connectionId, tab.id);
  assert.equal(view?.nodeId, attachment.nodeId);
  assert.equal(view?.generation, terminal.generation);
  assert.ok(Object.isFrozen(view));
  const other = await s.browser();
  other.open(8);
  node.opened();
  assert.notEqual(other.socket.last('term.opened').chatViewRef, ref);
  tab.drop();
  assert.equal(resolve(owner, ref), undefined);
  assert.ok(!JSON.stringify([s.logs, s.audit, s.metrics, node.socket.frames]).includes(ref));
});

test('a parked lease never reactivates an old reference after socket replacement', async (t) => {
  const s = scenario(t);
  const { node, browser } = await controlled(s);
  const resolve = s.service.resolveChatView;
  const ref = browser.socket.last('term.opened').chatViewRef;
  const view = resolve(owner, ref)!;
  browser.drop();
  const next = await s.browser(browser.id);
  assert.equal(resolve(owner, ref), undefined);
  next.resume(7);
  node.opened(undefined, 7);
  const fresh = next.socket.last('term.opened').chatViewRef;
  assert.notEqual(ref, fresh);
  assert.equal(resolve(owner, ref), undefined);
  assert.equal(resolve(owner, fresh)?.channelId, view.channelId);
  s.service.revokeShare(terminal.sid);
  assert.equal(resolve(owner, fresh), undefined);
});
