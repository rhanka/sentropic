// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import type { Binding } from "../../../../conversation/adapters/contract.js";
import type { ResolvedOpenTarget } from "./catalogue-watch.js";

type ShareTarget = Pick<ResolvedOpenTarget, "sid" | "generation" | "incarnation">;

export function captureShareIdentity(target: ShareTarget, revision: string): string {
  return JSON.stringify([target.sid, target.generation, target.incarnation, revision]);
}

export function captureShareBinding(binding: Binding, target: ShareTarget, revision: string): Binding {
  return { ...binding, root: { ...binding.root, identity: captureShareIdentity(target, revision) } };
}

export function captureBindingProof(binding: Binding, target: Pick<ResolvedOpenTarget, "socketPath" | "startedAt">): string {
  const { cli, root, pid, start, cwd, nativeId, sourceKey, version } = binding;
  return createHash("sha256").update(JSON.stringify([cli, root.identity, root.pid, root.start, root.uid,
    target.socketPath, target.startedAt, pid, start, cwd, nativeId, sourceKey, version])).digest("hex");
}

export function captureShareRevision(target: ShareTarget, identity: string): string | undefined {
  try {
    const tuple: unknown = JSON.parse(identity);
    if (!Array.isArray(tuple)) return;
    const revision: unknown = tuple[3];
    if (typeof revision === "string" && revision && identity === captureShareIdentity(target, revision)) return revision;
  } catch { return; }
}
