import { chmodSync, existsSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { readRunnerAuthority, resolveRunnerAuthorityPath, publishRunnerAuthority, invalidateRunnerAuthority } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-authority-store.js';
import { resolveExclusionsDir } from '../../src/workstation/local/h2a/runtime/remote-agent/exclusions.js';
import { createRemoteAgentSandbox } from './fixtures/remote-agent-sandbox.js';
import { epoch, identity } from './fixtures/rolling-link.js';

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

function locations() {
  const box = createRemoteAgentSandbox();
  onTestFinished(() => box.dispose());
  const base = box.env.XDG_RUNTIME_DIR!;
  vi.stubEnv('XDG_RUNTIME_DIR', base);
  const disk = join(resolveExclusionsDir(box), 'runner-authority.json');
  const publish = (ms: number) => publishRunnerAuthority({
    ...box, ...identity, serverNowMs: epoch, readBootMs: () => 500, authorityExpiresAtMs: epoch + ms,
  });
  return { box, base, disk, publish, current: () => resolveRunnerAuthorityPath(box) };
}

it.each(['missing', 'relative', 'mode', 'owner', 'symlink'])('rejects a %s runtime path and uses the private disk store', kind => {
  const { box, base, disk, publish, current } = locations();
  publish(1000);
  const first = current();
  if (kind === 'mode') chmodSync(base, 0o755);
  if (kind === 'owner') vi.spyOn(process, 'geteuid').mockReturnValue(statSync(base).uid + 1);
  if (kind === 'symlink') {
    const alias = join(box.base, 'alias');
    symlinkSync(base, alias);
    box.env.XDG_RUNTIME_DIR = alias;
  }
  if (kind === 'missing') delete box.env.XDG_RUNTIME_DIR;
  if (kind === 'relative') box.env.XDG_RUNTIME_DIR = './relative';
  vi.stubEnv('XDG_RUNTIME_DIR', box.env.XDG_RUNTIME_DIR);
  expect(publish(2000).state).toBe('valid');
  expect(current()).toBe(disk);
  expect(first.startsWith(base + '/')).toBe(true);
  expect(readRunnerAuthority(box)).toMatchObject({ record: { authorityExpiresAtMs: epoch + 2000 } });
  if (kind === 'mode') expect(statSync(base).mode & 0o777).toBe(0o755);
});

it('fences legacy readers before publishing, and a later legacy invalidation cannot uncover stale authority', () => {
  const { box, base, disk, publish, current } = locations();
  delete box.env.XDG_RUNTIME_DIR;
  vi.stubEnv('XDG_RUNTIME_DIR', undefined);
  publish(1000);
  const legacy = readFileSync(disk, 'utf8');
  box.env.XDG_RUNTIME_DIR = base;
  vi.stubEnv('XDG_RUNTIME_DIR', base);
  publish(2000);
  expect(JSON.parse(readFileSync(disk, 'utf8')).version).toBeUndefined();
  expect(statSync(current()).mode & 0o777).toBe(0o600);
  expect(statSync(dirname(current())).mode & 0o777).toBe(0o700);
  writeFileSync(disk, legacy);
  expect(readRunnerAuthority(box)).toMatchObject({ record: { authorityExpiresAtMs: epoch + 1000 } });
  rmSync(disk);
  expect(readRunnerAuthority(box).state).toBe('invalid');
  publish(3000);
  invalidateRunnerAuthority(box);
  expect(readRunnerAuthority(box).state).toBe('invalid');
});

it('does not follow a substituted runtime file or subdirectory', () => {
  const { box, base, publish, current } = locations();
  publish(1000);
  const file = current();
  expect(file.startsWith(base + '/')).toBe(true);
  const decoy = join(box.base, 'decoy');
  writeFileSync(decoy, readFileSync(file));
  rmSync(file);
  symlinkSync(decoy, file);
  expect(readRunnerAuthority(box).state).toBe('invalid');
  rmSync(dirname(file), { recursive: true });
  symlinkSync(box.root, dirname(file));
  publish(2000);
  expect(existsSync(join(box.root, 'runner-authority.json'))).toBe(false);
});
