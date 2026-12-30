import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { commands, type Reach } from '../src/ui/chat/commands.ts';
import { parseAttachmentEcho } from '../src/ui/chat/delivery.ts';
import type { Draft } from '../src/ui/chat/drafts.ts';
import type { FileOffer } from '../src/ui/chat/files.ts';

const names = ['notes.txt', 'report.pdf'];
const offer: FileOffer = { revision: 1, types: ['text', 'pdf'], maxFiles: 4, maxBytes: 10 * 1024 * 1024 };

function composer(t: TestContext, text = '') {
  const draft: Draft = { text };
  const uploads: string[] = [];
  const messages: { text: string; files?: readonly string[]; done: Parameters<Reach['submit']>[1] }[] = [];
  let grant: () => void = () => {};
  let epoch: number | undefined;
  let refused: string | undefined;
  const lines = {};
  const reach: Reach = {
    snapshot: () => ({ mapped: true, view: 'view', epoch, writable: epoch !== undefined, status: '', lines, send: epoch ? 'send' : 'take',
      refused: false, ended: false, resting: false, canAcquire: true, canRelease: false, catchingUp: false, unsure: false, take: 'chat.send' }),
    withControl(run) { grant = () => { epoch = 7; run(); }; },
    submit(text, done, _guard, files) { messages.push({ text, files, done }); return true; },
    interrupt: () => false, doubt() {}, acquire() {},
  };
  const fetcher: typeof fetch = async (url, options) => {
    assert.equal(String(url), '/api/v1/chat/sessions/sid/files');
    assert.equal(epoch, 7);
    const headers = new Headers(options!.headers);
    const name = decodeURIComponent(headers.get('X-Remote-File-Name')!);
    uploads.push(name);
    assert.match(headers.get('X-Remote-File-Sha256')!, /^[a-f0-9]{64}$/);
    if (refused === name) return Response.json({ reason: 'file-cut' }, { status: 503 });
    return Response.json({ name, file: (name === names[0] ? 'A' : 'B').repeat(22) }, { status: 201 });
  };
  const place = {};
  const actions = commands('sid', fetcher, reach, draft, () => ({
    state: 'live', requests: 0, capabilities: undefined, files: offer, waiting: false, turn: undefined, place,
  }), () => {}, () => {});
  t.after(() => actions.dispose());
  return { draft, uploads, messages, actions, grant: () => grant(), refuse: (name?: string) => { refused = name; } };
}

async function until(ready: () => boolean) {
  const deadline = Date.now() + 1000;
  while (!ready() && Date.now() < deadline) await new Promise<void>(resolve => setImmediate(resolve));
  assert.ok(ready());
}

test('a file-only tap waits for control and requires the exact transcript echo', async t => {
  const { actions, draft, uploads, messages, grant } = composer(t);
  await actions.addFiles([new File(['notes'], names[0])], {} as Document);
  actions.send('');
  assert.deepEqual(uploads, []);
  assert.equal(actions.draftFiles.length, 0);
  grant();
  await until(() => messages.length === 1);
  assert.deepEqual(uploads, [names[0]]);
  assert.equal(messages[0].text, ' ');
  assert.deepEqual(messages[0].files, ['A'.repeat(22)]);
  messages[0].done('sent');
  assert.equal(actions.delivery?.status, 'pending');
  actions.said('(attached: another.txt )', 'wrong');
  assert.equal(actions.delivery?.status, 'pending');
  actions.said('(attached: notes.txt )', 'received');
  assert.equal(actions.delivery?.status, 'applied');
  assert.equal(actions.delivery?.echo, 'received');
  assert.equal(draft.files, undefined);
  assert.deepEqual(parseAttachmentEcho('(attached: notes.txt report.pdf )')?.files.map(file => file.fileName), names);
  assert.equal(parseAttachmentEcho('Include (attached: ../elsewhere.txt )'), undefined);
});

test('a refused upload keeps the whole draft and a second tap reuses ordered receipts', async t => {
  const { actions, draft, uploads, messages, grant, refuse } = composer(t, 'Read these');
  await actions.addFiles(names.map(name => new File(['notes'], name)), {} as Document);
  refuse(names[1]);
  actions.send(draft.text);
  grant();
  await until(() => actions.delivery?.reason === 'file-cut');
  assert.equal(messages.length, 0);
  assert.equal(actions.delivery?.reason, 'file-cut');
  assert.equal(actions.draft, 'Read these');
  assert.equal(actions.draftFiles.length, 2);
  refuse();
  actions.retryFile(actions.delivery!.id);
  grant();
  await until(() => messages.length === 1);
  assert.deepEqual(uploads, [names[0], names[1], names[1]]);
  assert.deepEqual(messages[0].files, ['A'.repeat(22), 'B'.repeat(22)]);
  messages[0].done('uncertain');
  assert.equal(actions.retries, true);
  actions.retry();
  grant();
  await until(() => messages.length === 2);
  assert.deepEqual(uploads, [names[0], names[1], names[1]]);
  assert.deepEqual(messages.map(message => [message.text, message.files]),
    Array(2).fill(['Read these', ['A'.repeat(22), 'B'.repeat(22)]]));
  messages[1].done('sent');
  actions.said('Read these (attached: notes.txt report.pdf )', 'received');
  assert.equal(actions.delivery?.status, 'applied');
});
