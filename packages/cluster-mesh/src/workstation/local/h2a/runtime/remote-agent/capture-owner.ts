// SPDX-License-Identifier: Apache-2.0

import { readFile } from "node:fs/promises";
import { readRoot } from "../../../../conversation/claude-session.js";
import type { Binding, Root } from "../../../../conversation/adapters/contract.js";
import type { RecordOwner } from "../../../../conversation/adapters/gemini/record-owner.js";
import type { MuseHookLease } from "../../../../conversation/adapters/muse/index.js";
import type { OpenCodeServerLease } from "../../../../conversation/adapters/opencode/index.js";
import type { RemoteCaptureLauncher } from "./capture-launcher.js";

type Selection = { bootId: string } & (
  | { tool: "gemini" | "agy"; owner: RecordOwner }
  | { tool: "muse"; lease: MuseHookLease }
  | { tool: "opencode"; lease: OpenCodeServerLease }
);

/** A trusted host supplies the current foreground selection after checking
 * process ancestry, executable/version, cwd and the authenticated hook or
 * TUI route. Return null for absent, ambiguous, stale or suspended producers. */
export type ReadCaptureSelection = (root: Root, signal: AbortSignal) => Promise<Selection | null>;

export function createVerifiedCaptureLauncher(read: ReadCaptureSelection): RemoteCaptureLauncher {
  async function selected(root: Root, signal: AbortSignal) {
    signal.throwIfAborted();
    const selection = await read(root, signal);
    if (!selection) return;
    const binding = "owner" in selection ? selection.owner.binding : selection.lease.binding;
    if (binding.cli !== selection.tool || binding.root.sid !== root.sid || binding.root.identity !== root.identity ||
        binding.root.pid !== root.pid || binding.root.uid !== root.uid || binding.root.start !== root.start) return;
    const [boot, terminal, cli] = await Promise.all([
      readFile("/proc/sys/kernel/random/boot_id", { encoding: "utf8", signal }).catch(() => ""),
      readRoot(root.sid, root.identity, root.pid),
      readRoot(root.sid, root.identity, binding.pid)
    ]);
    signal.throwIfAborted();
    if (!boot || boot.trim() !== selection.bootId || terminal?.start !== root.start || terminal.uid !== root.uid ||
        cli?.start !== binding.start || cli.uid !== root.uid) return;
    return selection;
  }

  function tuple(binding: Binding) {
    return JSON.stringify([binding.cli, binding.pid, binding.start, binding.cwd,
      binding.nativeId, binding.sourceKey, binding.version]);
  }

  function checked<T extends MuseHookLease | OpenCodeServerLease>(input: T, bootId: string, root: Root): T {
    const expected = tuple(input.binding);
    return {
      ...input,
      async verify(signal) {
        const active = await selected(root, signal);
        return !!active && "lease" in active && active.bootId === bootId &&
          tuple(active.lease.binding) === expected && await input.verify(signal);
      }
    };
  }

  return {
    async recordOwner(root, tool, signal) {
      const active = await selected(root, signal);
      return active && "owner" in active && active.tool === tool
        ? { state: "bound", owner: active.owner } : { state: "refused" };
    },
    async muse(root, signal) {
      const active = await selected(root, signal);
      return active?.tool === "muse" ? checked(active.lease, active.bootId, root) : null;
    },
    async opencode(root, signal) {
      const active = await selected(root, signal);
      return active?.tool === "opencode" ? checked(active.lease, active.bootId, root) : null;
    }
  };
}
