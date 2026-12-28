/**
 * Process-source types and CLI-anchor derivation for the caller-session
 * proof (review B1–B4, corrected names table). The proof itself lives in
 * `caller-session.ts` and is NOT wired to any caller in this step:
 * `localSessionOwner`, `MCP_HELPERS`, the tmux path, `launchedTerminal`
 * and every refusing environment check stay exactly as they are.
 * Ancestry proves a command was spawned under a CLI, not that it is the
 * agent; transport identity (MCP `sessionId`) is the only MCP input.
 */
import { readFileSync, readlinkSync } from "node:fs";
import type { H2ASession } from "../session.js";
import { readKernelBootId } from "./local-files/presence.js";
import { frameNames, matchesAgent, matchesHelper, toolProofShapeFor, type ToolProofShape } from "./tools-capabilities.js";

export interface ProcFrame {
  readonly pid: number; readonly ppid: number; readonly startTime: number;
  readonly state: string; readonly comm: string;
  readonly exe?: string; readonly cmdline?: string;
}
export interface ProcSource {
  bootId(): string | undefined;
  frame(pid: number): ProcFrame | undefined;
}
export type CallerRef = { readonly channel: "cli"; readonly pid: number }
  | { readonly channel: "mcp"; readonly sessionId: string };
export type CallerProofResult =
  | { readonly ok: true; readonly instance: string; readonly anchorPid: number; readonly anchorStartTime: number; readonly rows: readonly H2ASession[] }
  | { readonly ok: false; readonly reason: string };
export type Anchor = { readonly pid: number; readonly startTime: number };
type Derived = { readonly anchor: Anchor } | { readonly reason: string };

function systemFrame(pid: number): ProcFrame | undefined {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
    const open = raw.indexOf("("); const close = raw.lastIndexOf(")");
    if (open < 0 || close < open) return undefined;
    const fields = raw.slice(close + 2).trim().split(/\s+/); // [0]=state, [1]=ppid, [19]=starttime
    const [ppid, startTime] = [Number(fields[1]), Number(fields[19])];
    if (!Number.isInteger(ppid) || !Number.isSafeInteger(startTime)) return undefined;
    let comm = raw.slice(open + 1, close);
    try { comm = readFileSync(`/proc/${pid}/comm`, "utf8").trim() || comm; } catch { /* keep stat comm */ }
    let exe: string | undefined; let cmdline: string | undefined;
    try { exe = readlinkSync(`/proc/${pid}/exe`); } catch { /* unreadable */ }
    try { cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " "); } catch { /* unreadable */ }
    return { pid, ppid, startTime, state: fields[0] ?? "", comm, ...(exe ? { exe } : {}), ...(cmdline ? { cmdline } : {}) };
  } catch { return undefined; }
}
export const systemProcSource: ProcSource = { bootId: () => readKernelBootId(), frame: systemFrame };

/** Frames read in one pass, snapshotted for the TOCTOU re-read comparison. */
export class FramePass {
  readonly seen = new Map<number, ProcFrame>();
  constructor(readonly proc: ProcSource) {}
  frame(pid: number): ProcFrame | undefined {
    const seen = this.seen.get(pid);
    if (seen) return seen;
    const frame = this.proc.frame(pid);
    if (frame) this.seen.set(frame.pid, frame);
    return frame;
  }
  strict(pid: number): ProcFrame | undefined {
    const frame = this.frame(pid);
    return frame && /^[RSDTtI]$/.test(frame.state) && frame.startTime > 0 ? frame : undefined;
  }
}

export const isShim = (f: ProcFrame): boolean => frameNames(f).includes("node") && (f.cmdline ?? "").includes("h2a-bridge-shim.mjs");

/** Copy of `isLaunchReader` parentage: the wrapper forks the reader next to its CLI. */
export function isReaderRow(row: H2ASession, own: ProcFrame, pass: FramePass, cliPid: number, cli: ProcFrame): boolean {
  if (row.pid === undefined || row.pid === cliPid || cli.ppid <= 1 || own.ppid !== cli.ppid) return false;
  const parent = pass.frame(cli.ppid);
  return !parent || (parent.comm.trim() !== "systemd" && parent.comm.trim() !== "init");
}

/** The MCP child reaches its CLI directly, over one shim/helper, or through a same-tool stack. */
function descendsToCli(pid: number, cliPid: number, tool: ToolProofShape, pass: FramePass): boolean {
  for (let cur = pid, hop = 0; hop < 8; hop += 1) {
    const frame = pass.strict(cur);
    if (!frame) return false;
    if (frame.ppid === cliPid) return true;
    const parent = pass.strict(frame.ppid);
    if (!parent || (!isShim(parent) && !matchesHelper(parent, tool) && !matchesAgent(parent, tool))) return false;
    cur = parent.pid;
  }
  return false;
}

export function deriveAnchor(row: H2ASession, pass: FramePass): Derived {
  if (row.mirroredAt !== undefined) return { reason: "mirrored-row" };
  if (row.state !== "live") return { reason: "row-not-live" };
  const tool = toolProofShapeFor(row.host);
  if (!tool) return { reason: "unknown-tool" };
  const boot = pass.proc.bootId();
  if (!boot || row.bootId !== boot) return { reason: "boot-mismatch" };
  if (row.pid === undefined || row.pid <= 1) return { reason: "row-frame-missing" };
  const own = pass.strict(row.pid);
  if (!own) return { reason: "row-frame-missing" };
  const cliPid = row.launchContext?.nativePty?.cliPid;
  if (cliPid !== undefined) {
    // Case A keeps today's `ownFrame` rule: absent startTime is tolerated only
    // here, with cliPid plus sibling/direct-child proof; never in Case B (B1).
    if (row.startTime !== undefined && row.startTime !== own.startTime) return { reason: "row-start-mismatch" };
    const cli = cliPid > 1 ? pass.strict(cliPid) : undefined;
    if (!cli) return { reason: "anchor-missing" };
    if (!matchesAgent(cli, tool)) return { reason: "anchor-not-agent" };
    return isReaderRow(row, own, pass, cliPid, cli) || descendsToCli(row.pid, cliPid, tool, pass)
      ? { anchor: { pid: cliPid, startTime: cli.startTime } } : { reason: "anchor-missing" };
  }
  if (row.startTime === undefined || row.startTime !== own.startTime) return { reason: "row-start-mismatch" };
  let parent = pass.strict(own.ppid);
  if (!parent) return { reason: "anchor-missing" };
  if (isShim(parent)) {
    const up = pass.strict(parent.ppid);
    if (!up) return { reason: "anchor-missing" };
    parent = up;
  }
  // Exactly one helper hop, pinned by (pid,startTime); no name inequality (B3).
  if (matchesHelper(parent, tool)) {
    const up = pass.strict(parent.ppid);
    if (!up) return { reason: "anchor-missing" };
    parent = up;
  }
  // The anchor must be an agent frame for this host, never a shell or service (B2).
  if (!matchesAgent(parent, tool)) return { reason: "anchor-not-agent" };
  return { anchor: { pid: parent.pid, startTime: parent.startTime } };
}
