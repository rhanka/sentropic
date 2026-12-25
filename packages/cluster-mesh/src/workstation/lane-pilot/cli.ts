#!/usr/bin/env node
import { readFileSync, readSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isatty } from 'node:tty';
import { resolve } from 'node:path';
import { createFileCapacityAdmission } from './admission.js';
import { createLanePilot } from './index.js';
import { checkNodeRuntimeVersion } from './runtime-pin.js';
import { executeSupervisedLane, type SupervisorRunPlan } from './supervisor.js';
import { LANE_EXIT_REFUSED, type HeadlessEngineProfile, type HeadlessLaneRole, type LaneEffort } from './types.js';
import { rehydrateExternalWorktreeLock } from './worktree.js';
import type { PeerCredReader } from './caller-cgroup.js';

export function parseFlag(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
}

// On Linux the child's AF_UNIX stdin socket identifies the process that relaunched
// the pilot. The original source of that process's stdin is unknown.
export const stdinPeer: PeerCredReader = fd => {
  if (fd !== 0 || process.platform !== 'linux') return;
  const result = spawnSync('/usr/bin/perl', ['-MSocket=SOL_SOCKET,SO_PEERCRED', '-e',
    'my $c = getsockopt(STDIN,SOL_SOCKET,SO_PEERCRED) or die; print join(" ",unpack("iII",$c))'],
  { cwd: '/', env: {}, stdio: [fd, 'pipe', 'ignore'], encoding: 'utf8', timeout: 2000 });
  if (result.status !== 0 || !/^\d+ \d+ \d+$/.test(result.stdout)) return;
  const [pid, uid, gid] = result.stdout.split(' ').map(Number);
  return { pid, uid, gid };
};

function stpArgs(args: readonly string[]) {
  const flags = new Set(['--profile', '--name', '--worktree', '--repo-root', '--model', '--conductor',
    '--max-turns', '--max-tokens', '--max-duration-ms']);
  for (let i = 0; i < args.length; i += 2) {
    if (!flags.delete(args[i]) || !args[i + 1] || args[i + 1].startsWith('--')) return false;
  }
  flags.delete('--conductor');
  return !flags.size;
}

export async function runCli(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const nodeCheck = checkNodeRuntimeVersion();
  if (!nodeCheck.ok) {
    process.stderr.write(`${JSON.stringify({ ok: false, code: 'lane-runtime-unsupported-node', reason: nodeCheck.reason })}\n`);
    return LANE_EXIT_REFUSED;
  }
  const [cmd, ...rest] = argv;
  const pilot = createLanePilot();
  if (cmd === 'doctor') {
    const report = await pilot.runWorkstationDoctor();
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report.ok ? 0 : 1;
  }
  if (cmd === 'status') {
    const laneName = parseFlag(rest, '--name');
    if (laneName) {
      const receipt = await pilot.readLaneStatus({ laneName, ...(parseFlag(rest, '--mirror-dir') ? { mirrorDir: parseFlag(rest, '--mirror-dir')! } : {}) });
      process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
      return receipt ? 0 : 1;
    }
    const fleet = await pilot.readFleetStatus();
    process.stdout.write(`${JSON.stringify(fleet, null, 2)}\n`);
    return 0;
  }
  if (cmd === '_supervise') {
    const stateFile = rest[0];
    if (!stateFile) { process.stderr.write('missing supervisor state file\n'); return 2; }
    const plan = JSON.parse(readFileSync(stateFile, 'utf8')) as SupervisorRunPlan;
    if (plan.req.profile === 'stp') return LANE_EXIT_REFUSED;
    const lock = plan.lockRef ? rehydrateExternalWorktreeLock(plan.lockRef) : undefined;
    lock?.stampSupervisor(process.pid);
    const capacity = createFileCapacityAdmission({ stateDir: plan.stateDir, policy: plan.policy, generationId: 'lane-pilot' });
    const receipt = await executeSupervisedLane(lock ? { ...plan, lock } : plan, { capacity });
    return receipt.state === 'done' ? 0 : 1;
  }
  if (cmd === 'run' || cmd === '_stp') {
    const profile = parseFlag(rest, '--profile') as HeadlessEngineProfile | undefined;
    if (cmd === '_stp' && profile !== 'stp') return LANE_EXIT_REFUSED;
    let brief: string | undefined;
    if (profile === 'stp') {
      if (!stpArgs(rest) || isatty(0)) {
        process.stderr.write('Usage: cluster-mesh-lane run --profile stp --name <job> --worktree <wt> --repo-root <root> --model <id> --max-turns <n> --max-tokens <n> --max-duration-ms <n> [--conductor <c>] < brief\n');
        return 2;
      }
      const buffer = Buffer.alloc(65_537);
      let size = 0;
      while (size < buffer.length) {
        const n = readSync(0, buffer, size, buffer.length - size, null);
        if (!n) break;
        size += n;
      }
      if (!size || size === buffer.length) return 2;
      const input = buffer.subarray(0, size);
      if (cmd === 'run') {
        return spawnSync(process.execPath, [fileURLToPath(import.meta.url), '_stp', ...rest],
          { input, stdio: ['pipe', 'inherit', 'inherit'] }).status ?? LANE_EXIT_REFUSED;
      }
      brief = input.toString('utf8');
    }
    const laneName = parseFlag(rest, '--name');
    const conductor = parseFlag(rest, '--conductor') ?? 'cli';
    const worktree = parseFlag(rest, '--worktree');
    const repoRoot = parseFlag(rest, '--repo-root') ?? worktree;
    const role = (profile === 'stp' ? 'review' : parseFlag(rest, '--role') ?? 'build') as HeadlessLaneRole;
    const promptFile = parseFlag(rest, '--prompt-file');
    const prompt = brief ?? (promptFile ? readFileSync(promptFile, 'utf8') : (parseFlag(rest, '--prompt') ?? ''));
    if (!profile || !laneName || !worktree || !repoRoot || !prompt) {
      process.stderr.write('Usage: cluster-mesh-lane run --profile agy|vibe --name <n> --worktree <wt> [--repo-root <r>] [--conductor <c>] [--role build|review|challenge] (--prompt <p> | --prompt-file <f>) [--model <m>] [--effort <e>] [--mirror-dir <d>] [--foreground] [--allow-docker]\n');
      return 2;
    }
    const model = parseFlag(rest, '--model'), effort = parseFlag(rest, '--effort') as LaneEffort | undefined;
    const mirrorDir = parseFlag(rest, '--mirror-dir'), envFile = parseFlag(rest, '--env-file');
    const trusted = parseFlag(rest, '--agy-trusted-workspace');
    const runner = profile === 'stp' ? createLanePilot({ ipcSocket: 0, peerCredReader: stdinPeer, expectedUid: process.getuid?.() }) : pilot;
    const receipt = await runner.launchHeadlessLane({
      laneName, conductor, profile, role,
      worktree: resolve(worktree), authorizedRepoRoot: resolve(repoRoot),
      ...(model ? { model } : {}), ...(effort ? { effort } : {}),
      ...(mirrorDir ? { mirrorDir: resolve(mirrorDir) } : {}),
      foreground: profile === 'stp' || rest.includes('--foreground'),
      ...(profile === 'stp' && { maxTurns: Number(parseFlag(rest, '--max-turns')), maxTokens: Number(parseFlag(rest, '--max-tokens')),
        maxDurationMs: Number(parseFlag(rest, '--max-duration-ms')) }),
      allowDocker: rest.includes('--allow-docker'),
      harness: { prompt, ...(envFile ? { envFile: resolve(envFile) } : {}), ...(trusted ? { agyTrustedWorkspace: resolve(trusted) } : {}) },
    });
    process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
    return receipt.state === 'done' || receipt.state === 'started' ? 0 : (receipt.code?.startsWith('lane-') ? LANE_EXIT_REFUSED : 1);
  }
  process.stderr.write('Usage: cluster-mesh-lane <run|status|doctor>\n');
  return 2;
}

if (process.argv[1] && /\/(?:cli\.js|cluster-mesh-lane)$/.test(process.argv[1])) {
  void runCli().then((code) => { process.exitCode = code; });
}
