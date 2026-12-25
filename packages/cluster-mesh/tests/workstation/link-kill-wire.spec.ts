import { expect, it } from 'vitest';
import { readRemoteControlKillFlag, setRemoteControlKillFlag } from '../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { day, pairingSite } from './fixtures/pairing-site.js';

it.each(['site', 'local'])('only acknowledges an order on its original socket (%s kill)', async source => {
  const link = await pairingSite();
  const socket = link.admit(day);
  const killId = 'k'.repeat(22);
  if (source === 'site') socket.receive('kill', { killId });
  else {
    setRemoteControlKillFlag(link.box.root);
    await link.tick(500);
  }
  const replies = socket.sent.filter(frame => frame.t === 'bye');
  expect(replies).toHaveLength(1);
  expect(replies[0]).toMatchObject({ ch: 0, reason: 'killed' });
  expect(replies[0].killId).toBe(source === 'site' ? killId : undefined);
  expect(socket.close).toHaveBeenCalledOnce();
  expect(link.client.start()).toMatchObject({ ok: false, reason: 'killed' });
  await link.tick(2 * day);
  expect(link.sockets).toHaveLength(1);
  expect(link.requests).toHaveLength(2);
  expect(readRemoteControlKillFlag(link.box.root).kill).toBe(true);
});
