/**
 * H7 (ruling Q6, REVIEW amendment 10): the durable `CLOCK_BOOTTIME` reading the
 * broker's pong window is measured from.
 *
 * The window the broker enforces starts at its own heartbeat scheduling and is
 * refreshed by every `pong` it receives. Before activation is confirmed the
 * broker may already hold the link, with no known start for that window.
 *
 * It has to be DURABLE because the process that has to wait is often not the one
 * that learned the reading: a worker killed by a crash, a host rebooted after a
 * power loss or a `SIGKILL` leaves no in-memory anchor behind, and dialling
 * blind into a link the broker still holds is what durably quarantines this
 * node. A clean stop removes the file instead: a `bye` and a close mean the
 * broker dropped the link, so the next worker must not wait for anything.
 */

import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { bootRecordPath } from "../../../../link/boot-record.js";
import { readBootId } from "../local-files/succession-lock.js";

export const REMOTE_TRUNK_PONG_ANCHOR_FILENAME = "trunk-pong-anchor.json" as const;

// Legacy readers treat a missing or unknown record as permission to dial.
// While runtime storage is in use, leave a guard they understand instead.
const GUARDED = Number.MAX_SAFE_INTEGER;
const marker = JSON.stringify({ lastPongSentBootMs: GUARDED });

// Old readers require exactly one JSON field. Bind the boot identity to
// this disk file separately so an older writer replacing it wins.
function stamp(path: string): string {
  const file = statSync(path, { bigint: true });
  return [file.dev, file.ino, file.ctimeNs].join("/");
}

function rememberBoot(disk: string): void {
  const tmp = disk + "." + randomUUID();
  try {
    const boot = readBootId();
    writeFileSync(tmp, JSON.stringify({ boot, stamp: stamp(disk) }), { mode: 0o600, flag: "wx" });
    renameSync(tmp, disk + ".boot");
  } finally { rmSync(tmp, { force: true }); }
}

/** Only explicit idle down may discard a previous boot's guard. Losing
 * the runtime directory by itself does not prove a reboot. */
export function obsoletePongAnchor(root: string, now: number | null, windowMs: number): boolean {
  const anchor = readTrunkPongAnchorBootMs(root);
  if (anchor === null) return false;
  if (now !== null && anchor !== GUARDED && (anchor > now || now - anchor >= windowMs)) return true;
  try {
    const disk = legacyPath(root);
    const saved = JSON.parse(readFileSync(disk + ".boot", "utf8"));
    const boot = readBootId();
    return !!boot && typeof saved.boot === "string" && !!saved.boot && saved.boot !== boot && saved.stamp === stamp(disk);
  } catch { return false; }
}

function legacyPath(root: string): string {
  return join(root, "remote-control", REMOTE_TRUNK_PONG_ANCHOR_FILENAME);
}

export function resolveTrunkPongAnchorPath(root: string): string {
  return bootRecordPath(legacyPath(root), "read", process.env, marker);
}

function readAnchor(path: string): number | null {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  if (Object.keys(rec).length !== 1) return null;
  const bootMs = rec["lastPongSentBootMs"];
  if (typeof bootMs !== "number" || !Number.isFinite(bootMs) || bootMs < 0) return null;
  return bootMs;
}

/** A lost runtime record owes the entire original window from restart. */
export function readTrunkPongAnchorBootMs(root: string, restartBootMs?: number | null): number | null {
  const path = resolveTrunkPongAnchorPath(root);
  const bootMs = readAnchor(path);
  if (bootMs === GUARDED || (bootMs === null && path !== legacyPath(root))) return restartBootMs ?? GUARDED;
  return bootMs;
}

/** Arm before dialing. No disk write is needed while the site waits for state.applied. */
export function guardTrunkPongWindow(root: string): boolean {
  // The restart fallback also reports GUARDED for a missing runtime slot.
  // Confirm the actual write and read the slot without that fallback.
  const path = writeAnchor(root, GUARDED);
  return path !== null && path === resolveTrunkPongAnchorPath(root) && readAnchor(path) === GUARDED;
}

/**
 * Record a newer reading. Written through a temporary file and renamed, so a
 * crash mid-write leaves the previous anchor rather than half a number -- the
 * direction that fails closed.
 */
export function publishTrunkPongAnchorBootMs(root: string, bootMs: number): void {
  if (!Number.isFinite(bootMs) || bootMs < 0) return;
  const previous = readTrunkPongAnchorBootMs(root);
  if (previous !== null && previous !== GUARDED && previous >= bootMs) return;
  writeAnchor(root, bootMs);
}

function writeAnchor(root: string, bootMs: number): string | null {
  let tmp: string | undefined;
  try {
    const path = bootRecordPath(legacyPath(root), "write", process.env, marker);
    const dir = dirname(path);
    tmp = `${path}.${randomUUID()}.tmp`;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(tmp, `${JSON.stringify({ lastPongSentBootMs: bootMs })}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
    if (bootMs === GUARDED || path === legacyPath(root)) rememberBoot(legacyPath(root));
    return path;
  } catch {
    // A hold-off this workstation cannot record is one the next worker cannot
    // honour; it is not a reason to fail the link that is working right now.
    try {
      if (tmp) rmSync(tmp, { force: true });
    } catch {
      // nothing else to clean
    }
    return null;
  }
}

/** A clean stop: the broker dropped the link, so nothing is owed. */
export function clearTrunkPongAnchor(root: string): void {
  try {
    rmSync(resolveTrunkPongAnchorPath(root), { force: true });
    rmSync(legacyPath(root), { force: true });
    rmSync(legacyPath(root) + ".boot", { force: true });
  } catch {
    // absent is the goal
  }
}
