// SPDX-License-Identifier: Apache-2.0

import { lstat } from "node:fs/promises";
import { join } from "node:path";
import type { CaptureActivation, RemoteCaptureContext } from "./launch-context.js";
import type { LaunchRegistration } from "./launch-registration.js";
import { captureEvidence } from "./launch-evidence.js";
import { bootId, descends, executableMatches, processStamp } from "./launch-process.js";
import { launchSelection, type Grant } from "./launch-selection.js";
import { combineSignals, listenCapture } from "./launch-wire.js";
import { getPage } from "./launch-opencode-get.js";
import { matchesAsset } from "./launch-install.js";
import { captureShareBinding } from "./launch-share.js";

const WITNESS_COUNT = 8;
const WITNESS_BYTES = 256 * 1024;

export async function startSupervisor(context: RemoteCaptureContext, directory: string, receipt: LaunchRegistration,
  activation: CaptureActivation, executablePin: { ino: number; dev: number; ctimeMs: number },
  entry: string, cleanup: () => Promise<void>) {
  const lifetime = new AbortController();
  const { tool, generation, owner } = receipt;
  const { root } = context;
  const assets = join(directory, "assets");
  const runtimeAssets = receipt.hashes.filter(([name]) => name === "common/send.mjs" || join(assets, name) === entry);
  let pid: number | undefined;
  let selection: ReturnType<typeof launchSelection> | undefined;
  const queued = new Map<AbortSignal, () => Promise<void>>();
  let witnessing = false;
  let admitting = 0;
  let witnessBytes = 0;
  let rpc: Awaited<ReturnType<typeof listenCapture>> | undefined;
  let monitor: ReturnType<typeof setInterval> | undefined;
  let closing: Promise<void> | undefined;
  function nextWitness() {
    if (witnessing || lifetime.signal.aborted) return;
    const next = queued.entries().next().value;
    if (!next) return;
    const [signal, run] = next;
    queued.delete(signal);
    witnessing = true;
    // A host callback must settle on abort. Keep the running slot charged
    // until it settles so an uncooperative host cannot accumulate callbacks.
    void run().finally(() => { witnessing = false; nextWitness(); });
  }

  async function admit(signal: AbortSignal) {
    if (admitting + queued.size + Number(witnessing) >= WITNESS_COUNT) return null;
    admitting++;
    try { return await selection?.admit(signal) ?? null; }
    finally { admitting--; }
  }
  const witness = await listenCapture<Grant | null>(context, join(directory, "w"), generation, (raw, peer, _request, bytes, admission) => {
    const frame = raw as { tool: unknown; witness: unknown };
    if (!pid || !selection || frame.tool !== tool || !Object.hasOwn(frame, "witness") ||
        lifetime.signal.aborted || admission?.signal.aborted || admitting + queued.size + Number(witnessing) >= WITNESS_COUNT ||
        witnessBytes + bytes > WITNESS_BYTES) return Promise.resolve(null);
    const active = selection;
    const child = pid;
    if (tool === "muse" && !admission && frame.witness && typeof frame.witness === "object") {
      // Discovery needs only the hook identity. Never queue pre-consent text.
      const { session_id, cwd, hook_event_name, agent_id, agent_type, capture_gap } = frame.witness as Record<string, unknown>;
      frame.witness = { session_id, cwd, hook_event_name, agent_id, agent_type, capture_gap };
    }
    // The observer can leave after sending its frame. Bound launcher work
    // separately from the observer's acknowledgement deadline.
    const signal = combineSignals([lifetime.signal, AbortSignal.timeout(2000), ...(admission ? [admission.signal] : [])]);
    witnessBytes += bytes;
    return new Promise<null>(resolve => {
      const finish = () => {
        signal.removeEventListener("abort", drop);
        witnessBytes -= bytes;
        resolve(null);
      };
      const drop = () => { if (queued.delete(signal)) finish(); };
      signal.addEventListener("abort", drop, { once: true });
      queued.set(signal, async () => {
        signal.removeEventListener("abort", drop);
        try {
          if (signal.aborted) return;
          const handler = { path: entry, version: activation.executable.version, digest: "",
            interpreter: { path: activation.node, entryIndex: 1 } };
          const origin = tool === "opencode" ? peer.pid === child
            : await executableMatches(peer.pid, handler, context.cwd);
          if (origin && !signal.aborted && await descends(peer.pid, child, root.uid) && !signal.aborted &&
              await activation.producer(peer.pid, child, entry, signal) === true && !signal.aborted) {
            await active.accept(frame.witness, signal, admission);
          }
        } catch {
          // A failed observer cannot affect the native CLI.
        } finally { finish(); }
      });
      nextWitness();
    });
  }, tool === "muse" ? admit : undefined);

  function close() {
    return closing ??= (async () => {
      lifetime.abort();
      clearInterval(monitor);
      selection?.clear();
      await Promise.all([witness(), rpc?.()]);
      await cleanup();
    })();
  }

  try {
    rpc = await listenCapture(context, join(directory, "r"), generation, async (unknown, peer, request) => {
      const raw = unknown as { method?: unknown; sourceKey?: unknown; revision?: unknown; path?: unknown; options?: unknown };
      const active = selection;
      const signal = combineSignals([request, lifetime.signal]);
      if (raw.method === "deactivate") {
        // Flush the acknowledgement before closing this connection with the rest.
        setImmediate(() => { void close().catch(() => {}); });
        return true;
      }
      if (!active) return null;
      if (raw.method === "selection") return active.current(signal);
      if (raw.method === "verify") return typeof raw.sourceKey === "string" &&
        (await active.current(signal))?.binding.sourceKey === raw.sourceKey;
      const access = await active.authorized(signal);
      if (!access || (raw.method !== "evidence" && raw.revision !== access.revision)) return null;
      const readSignal = combineSignals([signal, access.signal]);
      const binding = captureShareBinding(access.before.binding, context.target, access.revision);
      if (!await context.authorizeReader(peer, binding, access.revision, readSignal) ||
          (await active.authorized(readSignal))?.signal !== access.signal || readSignal.aborted) return null;
      if (raw.method === "evidence") return captureEvidence(context.target, access.before, activation, access.revision);
      if (access.before.binding.sourceKey !== raw.sourceKey) return null;
      if (raw.method === "authorize") return access.revision;
      let data: unknown;
      if (tool === "muse" && raw.method === "muse") {
        const range = raw.options as { before?: number; after?: number; limit: number };
        if (!range || !Number.isSafeInteger(range.limit) || range.limit < 1 || range.limit > 32 ||
            [range.before, range.after].some(value => value !== undefined && (!Number.isSafeInteger(value) || value < 0))) return null;
        data = await active.spool()?.lease.read(range, readSignal) ?? { high: 0, frames: [] };
      } else if (tool === "opencode" && raw.method === "get" && activation.get) {
        data = await getPage(activation.get, raw.path, access.before.binding.nativeId, readSignal);
      }
      return !readSignal.aborted && await context.authorizeReader(peer, binding, access.revision, readSignal) &&
        (await active.authorized(readSignal))?.signal === access.signal && !readSignal.aborted ? data : null;
    });
  } catch (error) { await witness(); throw error; }

  return {
    close,
    async attach(child: number) {
      pid = child;
      const initial = await processStamp(child);
      if (!initial || lifetime.signal.aborted) return;
      const binding = { root, cli: tool, cwd: context.cwd, pid: child, start: initial.start, version: activation.executable.version };
      const observe = async (signal: AbortSignal) => {
        const [terminal, foreground, boot, executable] = await Promise.all([
          processStamp(root.pid), processStamp(child), bootId(), lstat(activation.executable.path).catch(() => null),
        ]);
        if (signal.aborted || boot !== owner.bootId || terminal?.start !== root.start || terminal.uid !== root.uid ||
            foreground?.start !== initial.start || foreground.uid !== root.uid ||
            ["T", "t", "Z", "X"].includes(foreground.state!) || !terminal.tty || terminal.tty !== foreground.tty ||
            foreground.group < 1 || foreground.group !== terminal.foreground || foreground.group !== foreground.foreground ||
            !executable || !executable.isFile() || executable.ino !== executablePin.ino ||
            executable.dev !== executablePin.dev || executable.ctimeMs !== executablePin.ctimeMs ||
            !await descends(child, root.pid, root.uid) ||
            !await executableMatches(child, activation.executable, context.cwd)) return null;
        const main = await activation.observe(child, signal);
        const verified = await Promise.all(runtimeAssets.map(([name, digest]) => matchesAsset(join(assets, name), digest)))
          .catch(() => []);
        return !signal.aborted && verified.length === 2 && verified.every(Boolean) &&
          main?.main === true && main.cwd === context.cwd ? main : null;
      };
      selection = launchSelection({ tool, bootId: owner.bootId, binding, observe, authorize: context.authorize });
      let checking = false;
      monitor = setInterval(() => {
        if (checking) return;
        checking = true;
        void selection?.authorized(lifetime.signal).catch(() => selection?.clear()).finally(() => { checking = false; });
      }, 250);
    },
  };
}
