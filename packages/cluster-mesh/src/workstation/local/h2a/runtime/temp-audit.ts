import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, open, readdir, readlink, stat, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, normalize } from "node:path";
import { createEnvelope } from "../envelope.js";
// PORT-EDGE: inject (P8)
import { readMcpDelegationAttestations } from "../inject-ports.js";
import { conductorFor, conductorRootForPath } from "./governance/conductor.js";
import { withLocksAsync } from "./local-files/locks.js";
import { listPresence } from "./local-files/presence.js";
import { createLocalStore } from "./local-files/store.js";
import { assertWorkPath, NO_HOST_TEMP_POLICY, pathWithin, scopedTempDir } from "./scoped-temp.mjs";
import { inspectTempUsage, registeredLanes, type TempProcessWitness } from "./temp-usage.js";

type Lane = {
  id: string;
  cwd: string;
  tool?: string;
  conductor?: string;
};

type Finding = {
  path: string;
  tool?: string | undefined;
  lane?: string;
  workspace?: string;
  evidence?: "name" | "content" | "path" | "process-cwd";
  pid?: number;
  notification?: "sent" | "already-sent" | "no-conductor" | "failed";
};

const TEMP_TOOLS: ReadonlyArray<[RegExp, string]> = [
  [/^h2a-attach-/, "h2a"],
  [/^muse-(shell-sandbox|workspace-probe)-/, "muse"],
  [/^mistralai-vibe-login-shell-/, "vibe"],
  [/^tsx-\d+$/, "tsx"],
  [/^claude(?:-|$)/, "claude"],
  [/^codex(?:-|$)/, "codex"],
  [/^(?:agy|antigravity)(?:-|$)/, "agy"],
];

async function registeredAgents(root: string, roots: string[], warnings: string[]): Promise<Lane[]> {
  // PORT-EDGE: inject (P8)
  const { loadH2aRuntime } = await import("../inject-ports.js").catch(() => ({ loadH2aRuntime: undefined }));
  const runtime = await loadH2aRuntime?.().catch(() => undefined);
  const registry = runtime?.readTempAuditRegistry?.();
  if (registry?.state !== "ok") {
    warnings.push(registry?.reason ?? "H2A runtime registry unavailable.");
    return [];
  }
  const attestations = readMcpDelegationAttestations(root, warnings).values;
  return registry.entries.flatMap((row: any) => {
    if (row.kind === "remote" || !isAbsolute(row.cwd) || !roots.some(dir => pathWithin(dir, row.cwd))) return [];
    if (!row.tmuxSession && row.role !== "job") return [];
    const recordedOwners = new Set(attestations.filter(record =>
      record.workerTmuxSession === row.tmuxSession && record.workerPid === row.pid &&
      Date.parse(record.recordedAt ?? "") >= Date.parse(row.enrolledAt)
    ).map(record => record.delegatorInstance));
    const conductor = row.delegatorInstance ?? row.callbackTo ??
      (recordedOwners.size === 1 ? [...recordedOwners][0] : undefined);
    return [{ id: row.tmuxSession ?? row.id, cwd: normalize(row.cwd), tool: row.tool, ...(conductor ? { conductor } : {}) }];
  });
}

function uniqueLane(lanes: Lane[]): Lane | undefined {
  const unique = new Map(lanes.map(lane => [JSON.stringify(lane), lane]));
  return unique.size === 1 ? unique.values().next().value : undefined;
}

function laneAtPath(path: string, lanes: Lane[]): Lane | undefined {
  const matches = lanes.filter(lane => pathWithin(lane.cwd, path));
  const depth = Math.max(...matches.map(lane => lane.cwd.length));
  return uniqueLane(matches.filter(lane => lane.cwd.length === depth));
}

function nameMatches(name: string, lane: Lane): boolean {
  const id = lane.id.replace(/^(?:h2a|remote)-/, "");
  if (id.length < 4) return false;
  const literal = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[-_.])${literal}(?:[-_.]|$)`).test(name);
}

async function tempEntryHint(path: string, info: Stats, limit = 8192): Promise<string> {
  if (info.isSymbolicLink()) return readlink(path).catch(() => "");
  if (!info.isFile()) return "";
  // A file can disappear or be replaced between lstat and open. Check the
  // descriptor before reading, and never follow symlinks or block on a FIFO.
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
  if (!file) return "";
  try {
    const actual = await file.stat();
    if (!actual.isFile() || actual.dev !== info.dev || actual.ino !== info.ino || actual.uid !== info.uid) return "";
    const buffer = Buffer.alloc(limit);
    const { bytesRead } = await file.read(buffer);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } catch {
    return "";
  } finally {
    await file.close();
  }
}

async function directoryHint(path: string, info: Stats): Promise<string> {
  const dir = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW).catch(() => undefined);
  if (!dir) return "";
  try {
    const actual = await dir.stat();
    if (actual.uid !== info.uid || actual.dev !== info.dev || actual.ino !== info.ino) return "";
    const pinned = join("/proc/self/fd", String(dir.fd));
    const names = (await readdir(pinned)).sort().slice(0, 8);
    const hints = await Promise.all(names.map(async name => {
      const child = join(pinned, name);
      const stat = await lstat(child).catch(() => undefined);
      return stat?.uid === info.uid ? tempEntryHint(child, stat, 1024) : "";
    }));
    return hints.join("\n");
  } catch {
    return "";
  } finally {
    await dir.close();
  }
}

function contentLane(text: string, lanes: Lane[]): Lane | undefined {
  const paths = text.match(/\/[^\s"'<>|\x00]+/g) ?? [];
  return uniqueLane(paths.map(path => laneAtPath(normalize(path), lanes)).filter((lane): lane is Lane => lane !== undefined));
}

function containingProcesses(path: string, witnesses: TempProcessWitness[]): TempProcessWitness[] {
  return witnesses.filter(process => process.references.some(ref =>
    pathWithin(path, ref.path)));
}

async function recentFindings(
  tempRoot: string, since: number, lanes: Lane[], witnesses: TempProcessWitness[],
): Promise<Array<{ finding: Finding; lane?: Lane; key: string }>> {
  const entries = await readdir(tempRoot);
  const findings = [];
  for (const name of entries.sort()) {
    const path = join(tempRoot, name);
    const info = await lstat(path).catch(() => undefined);
    if (!info || info.uid !== process.getuid?.()) continue;
    const created = info.birthtimeMs || info.ctimeMs;
    if (created < since) continue;

    const tool = TEMP_TOOLS.find(([pattern]) => pattern.test(name))?.[1];
    let lane = uniqueLane(lanes.filter(candidate => nameMatches(name, candidate) &&
      (!tool || tool === "tsx" || tool === "h2a" || !candidate.tool || candidate.tool === tool)));
    let evidence: Finding["evidence"] = lane ? "name" : undefined;
    let pid: number | undefined;
    if (!lane) {
      const hint = await (info.isDirectory() ? directoryHint(path, info) : tempEntryHint(path, info));
      lane = contentLane(hint, lanes);
      if (lane) evidence = info.isSymbolicLink() ? "path" : "content";
    }
    if (!lane) {
      const matches = containingProcesses(join("/tmp", name), witnesses).flatMap(witness => {
        const cwd = witness.workspace ?? witness.cwd;
        if (!cwd) return [];
        const named = uniqueLane(lanes.filter(candidate =>
          candidate.id === witness.scope && pathWithin(candidate.cwd, cwd)));
        const owner = named ?? laneAtPath(cwd, lanes);
        return owner ? [{ lane: owner, pid: witness.pid }] : [];
      });
      lane = uniqueLane(matches.map(match => match.lane));
      if (lane) {
        evidence = "process-cwd";
        pid = matches[0]?.pid;
      }
    }
    const finding: Finding = { path, tool: tool ?? lane?.tool };
    if (lane && evidence) Object.assign(finding, { lane: lane.id, workspace: lane.cwd, evidence, ...(pid !== undefined ? { pid } : {}) });
    const key = createHash("sha256").update(JSON.stringify([path, info.dev, info.ino, created])).digest("hex");
    findings.push({ finding, ...(lane ? { lane } : {}), key });
  }
  return findings;
}

/** Local operator audit. The MCP doctor keeps its existing procfs-only scope. */
export async function auditTempUsage(workspace: string, storeRoot: string, options: {
  proc?: string;
  tempRoot?: string;
  now?: number;
  lanes?: Lane[];
} = {}) {
  const witnesses: TempProcessWitness[] = [];
  const report = await inspectTempUsage(workspace, options.proc, witness => witnesses.push(witness));
  if (report.status === "UNAVAILABLE") return report;
  const now = options.now ?? Date.now();
  const since = now - 24 * 60 * 60 * 1000;
  const warnings: string[] = [];
  const root = assertWorkPath(storeRoot);
  const roots = [report.workspace, ...await registeredLanes(report.workspace)];
  const agents = options.lanes ?? await registeredAgents(root, roots, warnings);
  const fallback = roots.filter(dir => !agents.some(lane => lane.cwd === dir)).map(dir => ({
    cwd: dir, id: dir === report.workspace ? dir : basename(dir),
  }));
  const tempRoot = options.tempRoot ?? "/tmp";
  let findings;
  try {
    const host = await stat(tempRoot);
    const visible: TempProcessWitness[] = [];
    for (const witness of witnesses) {
      const processTemp = options.proc ? host : await stat(join("/proc", String(witness.pid), "root", "tmp")).catch(() => undefined);
      if (processTemp?.dev === host.dev && processTemp.ino === host.ino) visible.push(witness);
    }
    findings = await recentFindings(tempRoot, since, [...agents, ...fallback], visible);
  } catch {
    return { ...report, ok: false, status: "UNAVAILABLE", reason: "Cannot read the system temporary directory." };
  }

  const offenders = findings.filter(row => row.lane !== undefined);
  if (offenders.length) {
    const store = createLocalStore({ root });
    const sessions = listPresence(root);
    const receipts = scopedTempDir(report.workspace, "no-tmp-audit", "");
    const elected = new Map<string, string | null>();
    await withLocksAsync([join(receipts, "notifications.lock")], async () => {
      for (const { finding, lane, key } of offenders) {
        if (!lane) continue;
        let recipient = lane.conductor;
        if (!recipient) {
          if (!elected.has(lane.cwd)) {
            const ids = new Set(sessions.filter(session =>
              session.mirroredAt === undefined && session.workspace?.path === lane.cwd).map(session => session.workspace!.id));
            const id = ids.size === 1 ? [...ids][0] : undefined;
            const workspacePath = id && conductorRootForPath(id, lane.cwd);
            elected.set(lane.cwd, id && workspacePath ? conductorFor({ root, workspaceId: id, workspacePath }).conductor : null);
          }
          recipient = elected.get(lane.cwd) ?? undefined;
        }
        if (!recipient) {
          finding.notification = "no-conductor";
          continue;
        }
        const id = `temp-audit-${key}`;
        const receipt = join(receipts, id);
        try {
          if (!await lstat(receipt).catch(() => undefined)) {
            store.putInboxMessage(recipient, createEnvelope({
              id, type: "event",
              actor: { instance: "h2a:no-tmp-audit", role: "AGENTS", scope: "scope:default" },
              target: { instance: recipient },
              body: {
                kind: "message", topic: "no-tmp-audit",
                text: `Lane ${JSON.stringify(lane.id)} used ${JSON.stringify(finding.path)} (evidence: ${finding.evidence}). ${NO_HOST_TEMP_POLICY}`,
              },
              createdAt: new Date(now).toISOString(),
            }));
            await writeFile(receipt, "", { mode: 0o600, flag: "wx" });
            finding.notification = "sent";
          } else {
            finding.notification = "already-sent";
          }
        } catch {
          finding.notification = "failed";
        }
      }
    });
  }
  return {
    ...report,
    ...(offenders.length ? { ok: false, status: "OFFENDERS" } : {}),
    audit: { since: new Date(since).toISOString(), entries: findings.map(row => row.finding), warnings },
  };
}
