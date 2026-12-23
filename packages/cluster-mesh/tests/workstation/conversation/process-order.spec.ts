import { fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createRemoteAgentSandbox } from '../fixtures/remote-agent-sandbox.js';
import { nativeCatalogueSid } from '../../../src/workstation/local/h2a/runtime/remote-agent/catalogue.js';
import { clearShareOptIn, resolveShareAllowlistFilePath, setShareOptIn } from '../../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';

it.each(['finishing', 'stalled'])('orders local withdrawal against a %s sender process', async mode => {
  const sandbox = createRemoteAgentSandbox();
  const sid = nativeCatalogueSid('demo');
  const where = { configDir: sandbox.configDir, env: sandbox.env };
  const file = resolveShareAllowlistFilePath(where);
  const receipt = join(sandbox.root, 'receipt');
  const share = setShareOptIn({ ...where, sid, hostGeneration: 'g', incarnation: 'i',
    liveChat: true, historyConsent: 'unmasked-history-v1' });
  expect(share.ok).toBe(true);
  const sender = fork(new URL('./pending-sender.mjs', import.meta.url), [file, sandbox.root, receipt, mode],
    { execArgv: [], env: sandbox.env });
  const exit = once(sender, 'exit');
  try {
    const ready = await Promise.race([once(sender, 'message'), exit]);
    expect(ready[0]).toBe('checked');
    const result = clearShareOptIn(sid, where);
    if (mode === 'finishing') {
      expect(result.ok).toBe(true);
      expect(existsSync(receipt)).toBe(true);
    } else {
      expect(result).toEqual({ ok: false, reason: 'share-allowlist-unavailable',
        message: 'share-allowlist-unavailable: conversation handoff unconfirmed' });
      sender.send('release');
    }
    expect((await exit)[0]).toBe(0);
    expect(clearShareOptIn(sid, where)).toMatchObject({ ok: true, removed: false });
  } finally {
    if (sender.connected && mode === 'stalled') sender.send('release');
    await exit;
    sandbox.dispose();
  }
});
