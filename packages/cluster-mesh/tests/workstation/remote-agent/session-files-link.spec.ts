import { expect, it, vi } from 'vitest';
import { shared, until } from '../conversation/broker.js';
import type { TerminalControlPort } from '../../../src/workstation/local/h2a/runtime/remote-agent/terminal-input.js';
import { pdf, pieces } from './session-files-fixture.js';

const announcedTypes = vi.hoisted(() => ['pdf', 'text'] as const);
vi.mock('../../../src/workstation/conversation/session-file-text.js', async load => ({
  ...await load<typeof import('../../../src/workstation/conversation/session-file-text.js')>(),
  sessionAttachmentTypes: () => announcedTypes,
}));

vi.mock('node:fs', async load => {
  const fs = await load<typeof import('node:fs')>();
  return { ...fs, statfsSync: () => ({ type: 0x01021994, blocks: 100, bavail: 100 }) };
});

it('announces and receives files over the production wire with a synthetic native lease', async () => {
  const host = { id: 'demo', generation: 'g1', incarnation: 'i1', latestSeq: 0, status: 'running',
    controlled: true, holderKind: 'remote' as const, controllerEpoch: 1, stopSignal: null, exit: null };
  const write = vi.fn();
  const port: TerminalControlPort = {
    state: async () => host,
    async acquire(id, controllerId) {
      return { granted: true, lease: { id, controllerId, role: 'controller',
        generation: host.generation, incarnation: host.incarnation, epoch: host.controllerEpoch } };
    },
    release: async () => host, close: vi.fn(), write, resize: vi.fn(), stopIfIncarnation: vi.fn(),
  };
  const boot = () => Math.trunc(60_000 + performance.now());
  const { broker, watch, sid, revision } = await shared(true, 'Attachments', boot, undefined, port);
  const ch = 2;
  watch();
  broker.say({ t: 'x-sx-options', ch, kind: 'query' });
  await until(() => broker.of('x-sx-options').length > 0);
  expect(broker.of('x-sx-options').at(-1)).toMatchObject({
    ch, kind: 'state', revision: 1, files: { types: announcedTypes, maxFiles: 4, maxBytes: 10485760 },
  });
  broker.say({ t: 'term.ctl', ch, sid, generation: host.generation, incarnation: host.incarnation,
    shareRevision: revision, action: 'acquire', leaseExpiresAtMs: Date.now() + 60_000 });
  await until(() => broker.of('term.ctl.state').some(record => record.state === 'granted'));
  broker.say({ t: 'x-sx-file', ch, ...pieces(pdf, 'note.pdf', 'valid')[0] });
  await until(() => broker.of('x-sx-file').some(record => record.kind !== 'got'));
  expect(broker.of('x-sx-file')).toMatchObject([
    { kind: 'got', upload: 'valid', next: 1 },
    { kind: 'kept', upload: 'valid', file: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/), name: 'note.pdf' },
  ]);
  const cached = pieces(Buffer.alloc(4097, 97), 'two.txt', 'cached');
  for (const piece of cached) broker.say({ t: 'x-sx-file', ch, ...piece });
  await until(() => broker.of('x-sx-file').some(record => record.upload === 'cached' && record.kind === 'kept'));
  for (const piece of cached) broker.say({ t: 'x-sx-file', ch, ...piece });
  await until(() => broker.of('x-sx-file').filter(record => record.upload === 'cached' && record.kind === 'kept').length === 2);
  expect(broker.of('x-sx-file').filter(record => record.upload === 'cached').map(record => record.kind))
    .toEqual(['got', 'got', 'kept', 'kept']);
  const [first, second] = pieces(Buffer.alloc(4097, 97), 'two.txt', 'interrupted');
  broker.say({ t: 'x-sx-file', ch, ...first });
  await until(() => broker.of('x-sx-file').some(record => record.upload === 'interrupted' && record.kind === 'got'));
  host.controllerEpoch++;
  broker.say({ t: 'x-sx-file', ch, ...second });
  await until(() => broker.of('x-sx-file').some(record => record.upload === 'interrupted' && record.kind === 'refused'));
  expect(broker.of('x-sx-file').at(-1)).toMatchObject({ kind: 'refused', reason: 'not-controller' });
  expect(write).not.toHaveBeenCalled();
});
