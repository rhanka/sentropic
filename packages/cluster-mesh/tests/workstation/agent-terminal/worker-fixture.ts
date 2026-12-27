// SPDX-License-Identifier: Apache-2.0
import { createAgentSession } from '../../../../chat-core/src/agent.js';
import * as terminal from '../../../src/workstation/agent-terminal/index.js';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { spawn } from 'node:child_process';
import { expect, vi } from 'vitest';
import { serveBrief } from '../../../src/workstation/agent-terminal/worker.js';
import * as models from '../../../src/workstation/agent-terminal/models/index.js';
import type { ModelRow } from '../../../src/workstation/agent-terminal/types.js';
import * as audit from '../../../src/workstation/lane-pilot/git-audit.js';
import * as worktrees from '../../../src/workstation/lane-pilot/worktree.js';
import { createLaneCapacityAdmission, createLanePilot, DEFAULT_WORKSTATION_POLICY, resolveStateDir,
  type GateReservation, type HeadlessLaneRequest } from '../../../src/workstation/lane-pilot/index.js';

export function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'stp-job-')), folder = join(home, 'review');
  const model = 'gpt-6.2-sol', prompt = '/compact private brief\n/loop off';
  vi.stubEnv('HOME', home).stubEnv('PATH', home).stubEnv('XDG_STATE_HOME', home).stubEnv('XDG_CONFIG_HOME', home).stubEnv('LC_ALL', 'fr_CA');
  const stateDir = resolveStateDir(DEFAULT_WORKSTATION_POLICY);
  const policy = { ...DEFAULT_WORKSTATION_POLICY, stateDir };
  const capacity = createLaneCapacityAdmission(policy, 'demo');
  const config = join(home, 'sentropic/stp/config.json');
  mkdirSync(join(home, 'sentropic/stp'), { recursive: true, mode: 0o700 });
  const settings = (loop: object) => writeFileSync(config, JSON.stringify({ loop }));
  settings({ allowPaid: true });
  mkdirSync(folder);
  writeFileSync(join(folder, 'example'), 'a little bird');
  vi.spyOn(worktrees, 'verifyDedicatedWorktree').mockReturnValue({ ok: true, info: {
    worktree: folder, repoRoot: home, baseSha: 'a'.repeat(40), commonGitDir: home, linkedGitDir: home, branch: 'review' } });
  vi.spyOn(audit, 'prepareLanePrivateGitDir').mockImplementation(p => ({ ...p,
    laneGitDir: home, dotGitPointerFile: '', configSha256: '', alternatesSha256: '' }));
  vi.spyOn(audit, 'auditLaneCommitsOutOfCage').mockReturnValue({ ok: true, auditedCommits: [], laneSha: 'a'.repeat(40) });
  const find = vi.fn(async (id: string): Promise<ModelRow | null> =>
    id === model ? { id, state: 'ready', provider: 'openai', contextWindow: 128000, maxOutput: 1024 } : null);
  vi.spyOn(terminal, 'loadAgent').mockResolvedValue(createAgentSession);
  vi.spyOn(models, 'createModels').mockReturnValue({ find, stop: async () => {},
    ensure: async () => ({ endpoint: 'fake:', token: 'broker-secret' }) } as unknown as models.Models);
  const response = (reported: string | null = model, content: Record<string, unknown>[] = [{ type: 'text', text: 'done' }],
    output = 4) => Response.json({ model: reported, content,
    stop_reason: content.some(block => block.type === 'tool_use') ? 'tool_use' : 'end_turn',
    usage: { input_tokens: 10, output_tokens: output } });
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => response());
  vi.stubGlobal('fetch', fetch);
  let pane = '', live = 0;
  vi.spyOn(process.stderr, 'write').mockImplementation(line => { pane += String(line); return true; });
  const onClose = vi.fn();
  const launch = vi.fn((_bin: string, args: string[], opts: object) => {
    const claim = readFileSync(join(stateDir, 'jobs/job.json'), 'utf8');
    expect(claim).not.toContain('private brief');
    const runId = JSON.parse(claim).initial.runId;
    expect(existsSync(join(stateDir, 'tmp', runId, 'prompt.txt'))).toBe(false);
    expect(JSON.stringify([args, opts])).not.toMatch(/private brief|broker-secret/);
    expect(args).toContain('--unshare-net');
    expect(args).toContain('--clearenv');
    expect(args).not.toContain('--bind');
    expect(args).toContain('--slice=h2a-agents-lanes.slice');
    const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
    const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr, kill() { stdin.end(); return true; } });
    live++;
    void serveBrief(stdin, stdout, folder).then(() => close(0), () => close(1));
    function close(code: number) { onClose(); live--; stdout.end(); stderr.end(); child.emit('close', code); }
    return child;
  });
  const rows = new Map<string, GateReservation>();
  const takeSlot = vi.fn((index: number): { index: number; fd: number } | undefined => ({ index, fd: 1 }));
  const probes = { freeDiskBytes: () => 100 * 1024 ** 3, scopeUnits: () => [], composeProjects: () => [], capacity };
  const group = vi.fn(() => '0::/user.slice/h2a-agents.slice');
  const pilot = createLanePilot({ policy, ipcSocket: {}, expectedUid: 42, peerCredReader: () => ({ uid: 42, pid: 123, gid: 42 }),
    readCgroup: group, admissionProbes: probes, doctorDeps: { nodeVersion: '24.18.0' }, supervisorDeps: {
      spawnImpl: launch as unknown as typeof spawn, capacity, admissionProbes: probes, gateDir: home,
      gateDeps: { memAvailableKiB: () => 1e9, psiSomeAvg10: () => 0, pollMs: 1 },
      gateStore: { putReservation: r => rows.set(r.id, r), dropReservation: id => rows.delete(id),
        listReservations: () => [...rows.values()], takeSlot, dropSlot() {}, readQuotaBlock: () => undefined },
    } });
  const request: HeadlessLaneRequest = { profile: 'stp', laneName: 'job', conductor: 'test', role: 'review',
    worktree: folder, authorizedRepoRoot: home, model, maxDurationMs: 5000, maxTurns: 3, maxTokens: 50000, harness: { prompt } };
  return { folder, stateDir, pilot, request, launch, onClose, fetch, find, response, settings, group, takeSlot, pane: () => pane,
    run: (changes?: Partial<HeadlessLaneRequest>) => pilot.launchHeadlessLane({ ...request, ...changes }),
    clean() {
      rmSync(home, { recursive: true, force: true });
      vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals();
      expect([live, rows.size, capacity.reserved]).toEqual([0, 0, 0]);
    } };
}
