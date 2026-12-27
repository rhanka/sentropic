import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { clearShareOptIn } from '../../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { shared, until } from './broker.js';
import { user } from './fixtures.js';
import { host } from './plugin-host.js';

it.each([false, true])('requests a prompt on the link and checks consent at dispatch (withdraw=%s)', async withdraw => {
  const { broker, sid, where, claude, watch, client } = await shared(true);
  claude.append(user('u2', 'go', { promptId: 'prompt-1' }));
  watch();
  const events = () => broker.of('sx.event').map(event => event.payload.data);
  await until(() => events().length === 5);
  const plugin = host(-1, false, join(claude.env.HOME, '.config'));
  expect(readFileSync(plugin.file('want'), 'utf8')).toMatch(/^[a-f0-9]{64}\?$/);
  let revoked = false;
  broker.beforeSend = record => {
    if (withdraw && record.t === 'sx.event' && record.payload.data.status === 'approval_required') {
      revoked = clearShareOptIn(sid, where).ok;
    }
  };
  claude.setSession({ status: 'waiting', waitingFor: 'permission prompt', statusUpdatedAt: plugin.now() });
  plugin.permission();
  plugin.state();
  await plugin.advance(0);
  if (withdraw) {
    await until(() => revoked && readdirSync(plugin.dir).length === 0);
    expect(events()).toHaveLength(5);
  } else {
    await until(() => events().at(-1)?.status === 'approval_required');
    const { displayId } = events().at(-1).metadata;
    expect(displayId).toBeTruthy();
    plugin.state('busy');
    claude.setSession({ status: 'busy' });
    await until(() => events().at(-1)?.status === 'approval_resolved');
    expect(events().slice(5)).toMatchObject([
      { status: 'approval_required', metadata: { displayId, toolName: 'Bash', target: 'ls' } },
      { status: 'approval_resolved', metadata: { displayId, outcome: 'cancelled' } },
    ]);
  }
  expect(client.getState()).toBe('ready');
});
