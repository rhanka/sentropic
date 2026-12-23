import { readlinkSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { readRunnerAuthority } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-authority-store.js';
import { readPublishedQualifiedClock, resolveQualifiedClockPath } from '../../src/workstation/local/h2a/runtime/remote-agent/qualified-clock-anchor.js';
import { linkStatusFilePath, readLinkStatusFile, writeLinkStatusFile } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-client.js';
import { createRemoteAgentSandbox } from './fixtures/remote-agent-sandbox.js';
import { epoch, rollingLink } from './fixtures/rolling-link.js';

const probe = vi.hoisted(() => vi.fn<(path: string) => void>());
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, fsyncSync(fd: number) {
    probe(readlinkSync(`/proc/self/fd/${fd}`));
    fs.fsyncSync(fd);
  }, renameSync(from: string, to: string) {
    probe(to);
    fs.renameSync(from, to);
  } };
});

function locations() {
  const sandbox = createRemoteAgentSandbox();
  onTestFinished(() => sandbox.dispose());
  const base = sandbox.env.XDG_RUNTIME_DIR!;
  vi.stubEnv('XDG_RUNTIME_DIR', base);
  return { base };
}

afterEach(() => { probe.mockReset(); vi.unstubAllEnvs(); });

it('rebuilds the clock and authority together after runtime cleanup', async () => {
  const { base } = locations();
  const { store, box, renew } = await rollingLink();
  const clock = resolveQualifiedClockPath(box.root);
  expect(clock.startsWith(base + '/')).toBe(true);
  rmSync(dirname(clock), { recursive: true });
  expect(readPublishedQualifiedClock(box).state).not.toBe('valid');
  renew(7800);
  await Promise.resolve();
  expect(readPublishedQualifiedClock(box)).toMatchObject({ anchor: { boundExpiresAtMs: epoch + 7800 } });
  expect(readRunnerAuthority(store)).toMatchObject({ record: { authorityExpiresAtMs: epoch + 7800 } });
});

it.each([[6500], [3100, 1500, 1800]])('keeps renewals off a slow disk (%i ms first wait)', async (...delays) => {
  const { base } = locations();
  const { client, store, box, renew, advance } = await rollingLink();
  const writes: string[] = [];
  probe.mockImplementation(path => {
    if (path.startsWith(box.root) || path.startsWith(box.configDir)) {
      writes.push(path);
      advance(delays.shift() ?? 0, false);
    }
  });
  for (const tick of [2000, 4000, 6000, 8000]) {
    advance(2000);
    renew(tick + 5800);
    await Promise.resolve();
  }
  expect(writes).toEqual([]);
  expect(client.getState()).toBe('ready');
  expect(readRunnerAuthority(store)).toMatchObject({ record: { authorityExpiresAtMs: epoch + 13800 } });
  expect(linkStatusFilePath(box.root).startsWith(base + '/')).toBe(true);
  expect(readLinkStatusFile(box.root)?.clockSampledAt).toBe(epoch + 8000);
});

it('prevents an older status retry from replacing a newer stop', async () => {
  locations();
  const { box } = await rollingLink();
  writeLinkStatusFile(box.root, { state: 'stopped', updatedAt: epoch + 200 });
  writeLinkStatusFile(box.root, { state: 'ready', updatedAt: epoch + 100 });
  expect(readLinkStatusFile(box.root)?.state).toBe('stopped');
});
