#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createFileCapacityAdmission } from './admission.js';
import { createLanePilot } from './index.js';
import { checkNodeRuntimeVersion } from './runtime-pin.js';
import { executeSupervisedLane, type SupervisorRunPlan } from './supervisor.js';
import { LANE_EXIT_REFUSED, type HeadlessEngineProfile, type HeadlessLaneRole, type LaneEffort } from './types.js';
import { rehydrateExternalWorktreeLock } from './worktree.js';

export function parseFlag(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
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
  if (cmd === 'run') {
    const profile = parseFlag(rest, '--profile') as HeadlessEngineProfile | undefined;
    const laneName = parseFlag(rest, '--name');
    const conductor = parseFlag(rest, '--conductor') ?? 'cli';
    const worktree = parseFlag(rest, '--worktree');
    const repoRoot = parseFlag(rest, '--repo-root') ?? worktree;
    const role = (parseFlag(rest, '--role') ?? 'build') as HeadlessLaneRole;
    const promptFile = parseFlag(rest, '--prompt-file');
    const prompt = promptFile ? readFileSync(promptFile, 'utf8') : (parseFlag(rest, '--prompt') ?? '');
    if (!profile || !laneName || !worktree || !repoRoot || !prompt) {
      process.stderr.write('Usage: cluster-mesh-lane run --profile agy|vibe --name <n> --worktree <wt> [--repo-root <r>] [--conductor <c>] [--role build|review|challenge] (--prompt <p> | --prompt-file <f>) [--model <m>] [--effort <e>] [--mirror-dir <d>] [--foreground] [--allow-docker]\n');
      return 2;
    }
    const model = parseFlag(rest, '--model'), effort = parseFlag(rest, '--effort') as LaneEffort | undefined;
    const mirrorDir = parseFlag(rest, '--mirror-dir'), envFile = parseFlag(rest, '--env-file');
    const trusted = parseFlag(rest, '--agy-trusted-workspace');
    const receipt = await pilot.launchHeadlessLane({
      laneName, conductor, profile, role,
      worktree: resolve(worktree), authorizedRepoRoot: resolve(repoRoot),
      ...(model ? { model } : {}), ...(effort ? { effort } : {}),
      ...(mirrorDir ? { mirrorDir: resolve(mirrorDir) } : {}),
      foreground: rest.includes('--foreground'),
      allowDocker: rest.includes('--allow-docker'),
      harness: { prompt, ...(envFile ? { envFile: resolve(envFile) } : {}), ...(trusted ? { agyTrustedWorkspace: resolve(trusted) } : {}) },
    });
    process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
    return receipt.state === 'done' || receipt.state === 'started' ? 0 : (receipt.code?.startsWith('lane-') ? LANE_EXIT_REFUSED : 1);
  }
  process.stderr.write('Usage: cluster-mesh-lane <run|status|doctor>\n');
  return 2;
}

if (process.argv[1] && process.argv[1].endsWith('cli.js')) {
  void runCli().then((code) => { process.exitCode = code; });
}
