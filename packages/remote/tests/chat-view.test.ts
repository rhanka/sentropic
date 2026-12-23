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

test('trunk remap requires a current catalogue and never follows a replacement incarnation', async (t) => {
  const s = scenario(t);
  const { node, browser } = await controlled(s);
  const resolve = s.service.resolveChatView;
  const old = browser.socket.last('term.opened').chatViewRef;
  node.drop();
  assert.equal(resolve(owner, old), undefined);
  const replacement = s.node();
  replacement.opened(undefined, 7);
  const fresh = browser.socket.last('term.opened').chatViewRef;
  assert.notEqual(fresh, old);
  assert.equal(resolve(owner, fresh), undefined);
  replacement.catalogue();
  assert.equal(resolve(owner, old), undefined);
  assert.equal(resolve(owner, fresh)?.incarnation, terminal.incarnation);
  replacement.receive({
    v: 1, ch: 1, s: 3, catSeq: 3, t: 'cat.snapshot.part', nodeId: attachment.nodeId,
    snapId: 'new', part: 0, rows: [{ ...terminal, incarnation: 'new', operable: true, workStatus: 'idle' }],
  }, 300);
  replacement.receive({
    v: 1, ch: 1, s: 4, catSeq: 4, t: 'cat.snapshot.end', nodeId: attachment.nodeId,
    snapId: 'new', partCount: 1, totalRows: 1, truncatedRows: 0,
  }, 180);
  assert.equal(resolve(owner, fresh), undefined);
});

test('a share change between open and acknowledgement cannot authorize a stale mapping', async (t) => {
  const s = scenario(t);
  const node = s.node();
  const tab = await s.browser();
  node.catalogue();
  tab.open();
  node.receive({
    v: 1, ch: 1, s: 3, catSeq: 3, t: 'cat.snapshot.part', nodeId: attachment.nodeId,
    snapId: 'new', part: 0, rows: [{ ...terminal, shareRevision: 'new', operable: true, workStatus: 'idle' }],
  }, 300);
  node.receive({
    v: 1, ch: 1, s: 4, catSeq: 4, t: 'cat.snapshot.end', nodeId: attachment.nodeId,
    snapId: 'new', partCount: 1, totalRows: 1, truncatedRows: 0,
  }, 180);
  node.opened();
  assert.equal(tab.socket.all('term.opened').length, 0);
  tab.open();
  node.opened();
  const ref = tab.socket.last('term.opened').chatViewRef;
  assert.equal(s.service.resolveChatView(owner, ref)?.shareRevision, 'new');
  tab.send({ t: 'term.close', ch: 2, sid: terminal.sid });
  assert.equal(s.service.resolveChatView(owner, ref), undefined);
});
