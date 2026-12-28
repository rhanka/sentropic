import { createConversationModule } from '../../../src/workstation/conversation/index.js';
import { findClaudeSession } from '../../../src/workstation/conversation/claude-session.js';
import * as profile from '../../../src/workstation/conversation/claude-profile.js';
import { observer, tick } from '../fixtures/terminal-observer.js';
import { isSxWatch } from '../../../src/trunk/sx.js';
import type { ClaudeOrder } from "../../../src/trunk/claude-change.js";
import { createLeaseDeadlineClock } from "../../../src/workstation/local/h2a/runtime/remote-agent/lease-deadline.js";
import { createTerminalInput, type TerminalControlPort } from "../../../src/workstation/local/h2a/runtime/remote-agent/terminal-input.js";
import { captured } from "./fixtures/claude-picker.js";
import { HISTORY_CONSENT } from '../../../src/workstation/conversation/consent.js';
import { mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { withHandoff } from '../../../src/workstation/conversation/handoff.js';
import { checkStores, ShareUpdateInProgress } from '../../../src/workstation/conversation/read-gate.js';
import * as link from '../../../src/workstation/link/index.js';
import { isConversationAllowed } from '../../../src/workstation/local/h2a/runtime/remote-agent/conversation-consent.js';
import * as local from '../../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { clearSessionExcluded, resolveExclusionsFilePath, resolveExclusionsLockPath, setSessionExcluded } from '../../../src/workstation/local/h2a/runtime/remote-agent/exclusions.js';
import { resolveShareServingStatePath } from '../../../src/workstation/local/h2a/runtime/remote-agent/serving-state.js';
import { createRemoteAgentSandbox } from '../fixtures/remote-agent-sandbox.js';
import { answer, fakeClaude, turnEnd, user } from './fixtures.js';
import { opened } from './poll.js';

vi.mock('node:fs/promises', async load => {
  const fs = await load<typeof import('node:fs/promises')>();
  return { ...fs, open: vi.fn(fs.open) };
});

function shared() {
  const box = createRemoteAgentSandbox();
  onTestFinished(() => box.dispose());
  const { root, configDir, env } = box;
  const sid = link.nativeCatalogueSid('demo');
  const grant = { root, configDir, env, sid, incarnation: 'i', hostGeneration: 'g' };
  const share = local.setShareOptIn({ ...grant, liveChat: true, historyConsent: HISTORY_CONSENT });
  if (!share.ok) throw new Error(share.message);
  const input = { ...grant, shareRevision: share.entry.shareRevision };
  const files = {
    share: link.resolveShareAllowlistFilePath(input), exclusion: resolveExclusionsFilePath(input),
    serving: resolveShareServingStatePath(root), kill: join(root, 'remote-control', 'kill'),
    lock: resolveExclusionsLockPath(input),
  };
  // Hold the exact owner document a terminal publishes across an asynchronous poll.
  function reader(gate = link.withShareGateDecision) {
    let owner = '';
    const result = gate(input, () => { owner = readFileSync(files.lock, 'utf8'); });
    expect(result.allowed).toBe(true);
    writeFileSync(files.lock, owner, { mode: 0o600, flag: 'wx' });
  }
  return { files, input, reader, allowed: () => isConversationAllowed(input) };
}

it.each(['local', 'public'])('delivers the queued text in one poll under the %s terminal lock', async source => {
  const { input, files, allowed, reader } = shared();
  const { stream, channel, sent, claude, closed } = await opened();
  onTestFinished(() => stream.close());
  channel.allowed = allowed;
  channel.handoff = dispatch => withHandoff(dirname(files.share), input.root, async current => {
    if (await allowed() && current()) dispatch(current);
  });
  claude.append(user('next', 'due now'));
  reader(source === 'public' ? link.withShareGateDecision : local.withShareGateDecision);
  await stream.tick();
  expect(JSON.stringify(sent.slice(2))).toContain('due now');
  expect(closed).not.toHaveBeenCalled();
  unlinkSync(files.lock);
  expect(link.clearShareOptIn(input.sid, input).ok).toBe(true);
  claude.append(user('later', 'never sent'));
  await stream.tick();
  expect(closed).toHaveBeenCalledWith('access-refused');
  expect(JSON.stringify(sent)).not.toContain('never sent');
});

it('permits a complete terminal lock cycle between the store read and validation', async () => {
  const { files, input } = shared();
  const result = await checkStores(files, () => link.withShareGateDecision(input, () => {}).allowed);
  expect(result).toBe(true);
});

it.each(['share', 'exclusion'] as const)('retries an atomic, same-size %s replacement during a read', async key => {
  const { files, allowed, reader } = shared();
  writeFileSync(files.exclusion, JSON.stringify({ version: 2, entries: [] }));
  const path = files[key];
  reader();
  await expect(checkStores(files, () => {
    writeFileSync(path + '.new', readFileSync(path));
    renameSync(path + '.new', path);
    return true;
  })).rejects.toBeInstanceOf(ShareUpdateInProgress);
  expect(await allowed()).toBe(true);
});

it.each(['legacy', 'writer', 'unknown', 'truncated', 'marker only', 'wrong pid', 'symlink', 'directory'])(
  'defers for a lock (%s) and resumes under the next verified reader', async kind => {
    const { files, reader, allowed } = shared();
    reader();
    const real = JSON.parse(readFileSync(files.lock, 'utf8'));
    unlinkSync(files.lock);
    if (kind === 'directory') mkdirSync(files.lock);
    else if (kind === 'symlink') symlinkSync(files.share, files.lock);
    else {
      const legacy = { pid: process.pid, startedAt: new Date().toISOString(), hostname: 'local' };
      const owner = kind === 'legacy' ? legacy : kind === 'writer' ? { ...real, protocol: undefined }
        : kind === 'wrong pid' ? { ...real, pid: process.pid + 1 }
        : kind === 'marker only' ? { protocol: real.protocol } : { ...real, protocol: 'unknown' };
      writeFileSync(files.lock, kind === 'truncated' ? '{' : JSON.stringify(owner));
    }
    await expect(allowed()).rejects.toBeInstanceOf(ShareUpdateInProgress);
    renameSync(files.lock, files.lock + '.old');
    reader();
    expect(await allowed()).toBe(true);
  });

it('cannot turn an unrecognized lock into a reader halfway through a check', async () => {
  const { files, reader, allowed } = shared();
  writeFileSync(files.lock, '{}');
  await expect(checkStores(files, () => {
    unlinkSync(files.lock);
    reader();
    return true;
  })).rejects.toBeInstanceOf(ShareUpdateInProgress);
  expect(await allowed()).toBe(true);
});

it('cannot combine the old share with the lifted exclusion or deliver from a cancelled pin', async () => {
  const { files, input, allowed, reader } = shared();
  await withHandoff(dirname(files.share), input.root, async current => {
    reader();
    expect(await allowed()).toBe(true);
    unlinkSync(files.lock);
    expect(setSessionExcluded(input.sid, input).ok).toBe(true);
    expect(await allowed()).toBe(false);
    // Pin the old share descriptor, then lift the exclusion only after withdrawing.
    // This pair would grant access even though the stores never allowed it.
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    let resume!: () => void;
    const changed = new Promise<void>(resolve => { resume = resolve; });
    await vi.mocked(open).withImplementation(async (...args) => {
      if (args[0] === files.exclusion) await changed;
      const fd = await fs.open(...args);
      if (args[0] === files.share) {
        expect(link.clearShareOptIn(input.sid, input).ok).toBe(true);
        expect(clearSessionExcluded(input.sid, input).ok).toBe(true);
        resume();
      }
      return fd;
    }, async () => {
      await expect(allowed()).rejects.toBeInstanceOf(ShareUpdateInProgress);
    });
    expect(current()).toBe(false);
    expect(await allowed()).toBe(false);
  });
});
