/**
 * `proveCallerSession`: which live session a command comes from, the same
 * for every supported tool (review B1–B7, B10). Unused by any existing caller
 * in this step. The whole proof runs twice and the two snapshots must match,
 * covering row derivation and the caller chain in one re-read order (TOCTOU).
 * Known gap: a child agent with no session row and a name no table recognises
 * looks like an ordinary command here. A central attachment must never call
 * this proof with `channel: "cli"` (the daemon's own pid would prove the seat
 * of whatever agent started it); refuse that at the future wiring point.
 */
import type { H2ASession } from "../session.js";
import { canonicalAddress } from "./local-files/paths.js";
import { deriveAnchor, FramePass, isReaderRow, isShim, type Anchor, type CallerProofResult, type CallerRef, type ProcFrame, type ProcSource } from "./caller-proof.js";
import { agentToolOf, matchesHelper, toolProofShapeFor } from "./tools-capabilities.js";

function sameWorkspace(a: H2ASession, b: H2ASession, strictPair = false): boolean {
  if (a.host?.toLowerCase() !== b.host?.toLowerCase() || a.workspace?.path !== b.workspace?.path) return false;
  const [ia, ib] = [a.workspace?.id, b.workspace?.id];
  if (ia === undefined || ib === undefined) return !strictPair && ia === ib;
  return canonicalAddress(ia) === canonicalAddress(ib);
}

/** Rows at one anchor bind only as one instance, or as a reader+MCP pair (B6/B10). */
function bindGroup(rows: readonly H2ASession[], anchor: Anchor, pass: FramePass): { instance: string; rows: H2ASession[] } | undefined {
  if (new Set(rows.map((r) => r.instance)).size === 1) {
    return rows.every((r) => sameWorkspace(rows[0]!, r)) ? { instance: rows[0]!.instance, rows: [...rows] } : undefined;
  }
  if (rows.length !== 2) return undefined;
  const cli = pass.strict(anchor.pid);
  if (!cli) return undefined;
  const readerOf = (r: H2ASession): boolean => {
    const own = r.pid !== undefined ? pass.strict(r.pid) : undefined;
    return own !== undefined && isReaderRow(r, own, pass, anchor.pid, cli);
  };
  const [a, b] = rows as readonly [H2ASession, H2ASession];
  const [ra, rb] = [readerOf(a), readerOf(b)];
  if (ra === rb) return undefined;
  const [reader, mcp] = ra ? [a, b] : [b, a];
  return sameWorkspace(reader, mcp, true) && reader.workspace?.path !== undefined
    ? { instance: mcp.instance, rows: [mcp, reader] } : undefined;
}

const SHELLS = new Set(["bash", "sh", "dash", "zsh", "fish", "ksh"]);

/** The program that owns a row without a proven anchor, above shells, the bridge and the tool's own helper. */
function ownerOf(row: H2ASession, pass: FramePass): ProcFrame | undefined {
  const own = row.mirroredAt === undefined && row.pid !== undefined ? pass.strict(row.pid) : undefined;
  if (!own || (row.startTime !== undefined && row.startTime !== own.startTime)) return undefined;
  const tool = toolProofShapeFor(row.host);
  let owner = pass.strict(own.ppid);
  for (let hop = 0; owner && hop < 8; hop += 1) {
    if (!SHELLS.has(owner.comm.trim()) && !isShim(owner) && !(tool && matchesHelper(owner, tool))) return owner;
    owner = pass.strict(owner.ppid);
  }
  return undefined;
}

/** (pid,startTime) pairs a child cut must refuse on, renamed binaries included (B3/B4). */
function collectCutPairs(known: readonly H2ASession[], anchors: ReadonlyMap<string, Anchor>, pass: FramePass): Set<string> {
  const pairs = new Set<string>();
  for (const r of known) {
    if (r.pid !== undefined && r.startTime !== undefined) pairs.add(`${r.pid}:${r.startTime}`);
    const owner: Anchor | undefined = anchors.get(r.sessionId) ?? ownerOf(r, pass);
    if (owner) pairs.add(`${owner.pid}:${owner.startTime}`);
    const cliPid = r.launchContext?.nativePty?.cliPid;
    if (cliPid !== undefined) { const f = pass.frame(cliPid); if (f) pairs.add(`${cliPid}:${f.startTime}`); }
  }
  return pairs;
}

interface PassOutcome { readonly result: CallerProofResult; readonly snapshot: string }

function computePass(live: readonly H2ASession[], caller: CallerRef, pass: FramePass, known: readonly H2ASession[]): PassOutcome {
  const anchors = new Map<string, Anchor>(); const reasons = new Map<string, string>();
  for (const r of live) {
    const derived = deriveAnchor(r, pass);
    if ("anchor" in derived) anchors.set(r.sessionId, derived.anchor); else reasons.set(r.sessionId, derived.reason);
  }
  const cutPairs = collectCutPairs(known, anchors, pass);
  const chain: ProcFrame[] = [];
  const finish = (result: CallerProofResult): PassOutcome => ({
    result,
    snapshot: JSON.stringify([result, chain.map((f) => [f.pid, f.ppid, f.startTime, f.comm, f.exe])]),
  });
  const proved = (anchor: Anchor, bound: { instance: string; rows: H2ASession[] }): PassOutcome =>
    finish({ ok: true, instance: bound.instance, anchorPid: anchor.pid, anchorStartTime: anchor.startTime, rows: bound.rows });
  if (caller.channel === "mcp") {
    const row = live.find((r) => r.sessionId === caller.sessionId);
    if (!row) return finish({ ok: false, reason: "no-matching-session" });
    const anchor = anchors.get(row.sessionId);
    if (!anchor) return finish({ ok: false, reason: reasons.get(row.sessionId) ?? "no-matching-session" });
    const group = live.filter((r) => { const a = anchors.get(r.sessionId); return a?.pid === anchor.pid && a?.startTime === anchor.startTime; });
    const bound = bindGroup(group, anchor, pass);
    return bound ? proved(anchor, bound) : finish({ ok: false, reason: "ambiguous-session" });
  }
  const visited = new Set<number>();
  for (let cur = caller.pid; cur > 1 && !visited.has(cur);) {
    visited.add(cur);
    const frame = pass.strict(cur);
    if (!frame) break;
    chain.push(frame); cur = frame.ppid;
  }
  const matches = live.flatMap((row) => {
    const anchor = anchors.get(row.sessionId);
    const idx = anchor ? chain.findIndex((f) => f.pid === anchor.pid && f.startTime === anchor.startTime) : -1;
    return anchor && idx >= 0 ? [{ row, anchor, idx }] : [];
  });
  if (!matches.length) return finish({ ok: false, reason: "no-matching-session" });
  const minIdx = Math.min(...matches.map((m) => m.idx));
  const atMin = matches.filter((m) => m.idx === minIdx);
  const anchor = atMin[0]!.anchor;
  // Process proof cannot separate sub-agents that run inside the same process (B5).
  for (let j = minIdx - 1; j >= 0; j -= 1) {
    const frame = chain[j]!;
    if (cutPairs.has(`${frame.pid}:${frame.startTime}`)) return finish({ ok: false, reason: "caller-is-child-agent" });
    if (agentToolOf(frame)) return finish({ ok: false, reason: "caller-is-child-agent" });
  }
  const bound = bindGroup(atMin.map((m) => m.row), anchor, pass);
  return bound ? proved(anchor, bound) : finish({ ok: false, reason: "ambiguous-session" });
}

export function proveCallerSession(
  live: readonly H2ASession[], caller: CallerRef, proc: ProcSource, knownRows: readonly H2ASession[] = live,
): CallerProofResult {
  const first = computePass(live, caller, new FramePass(proc), knownRows);
  const second = computePass(live, caller, new FramePass(proc), knownRows);
  return second.snapshot === first.snapshot ? first.result : { ok: false, reason: "tree-changed" };
}
