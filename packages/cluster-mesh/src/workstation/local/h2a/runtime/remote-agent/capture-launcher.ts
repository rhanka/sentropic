// SPDX-License-Identifier: Apache-2.0

import { createVerifiedCaptureLauncher, type ReadCaptureSelection } from "./capture-owner.js";
import type { CaptureEvidence } from "./capture-identity.js";
import type { ResolvedOpenTarget } from "./catalogue-watch.js";
import { loadH2aRuntime } from "../../inject-ports.js";
import type { Adapter, Cli, Root, Source } from "../../../../conversation/adapters/contract.js";
import { createGeminiAdapter } from "../../../../conversation/adapters/gemini/index.js";
import { createAgyAdapter } from "../../../../conversation/adapters/agy/index.js";
import type { RecordOwnerPort } from "../../../../conversation/adapters/gemini/record-owner.js";
import { createMuseAdapter, type MuseHookLease } from "../../../../conversation/adapters/muse/index.js";
import { createOpenCodeAdapter, type OpenCodeServerLease } from "../../../../conversation/adapters/opencode/index.js";

export { createVerifiedCaptureLauncher, type ReadCaptureSelection } from "./capture-owner.js";
export { launchRemoteCapture } from "./launch-entry.js";
export { createRemoteCapturePorts } from "./launch-ports.js";
export { captureBindingProof, captureShareBinding } from "./launch-share.js";
export type { CaptureActivation, CapturePortsContext, CaptureTool, LaunchTarget, MainCaptureSession,
  RemoteCaptureContext, RemoteCaptureResult } from "./launch-context.js";
export { createMuseHookSpool } from "../../../../conversation/adapters/muse/index.js";

/** Implemented by the injected local h2a runtime. Resolve an already managed
 * foreground selection, with boot, process, executable and producer proof.
 * Discovery must return metadata only and must never launch a CLI. */
export interface RemoteCaptureLauncher {
  evidence?(target: ResolvedOpenTarget): Promise<readonly CaptureEvidence[]>;
  recordOwner: RecordOwnerPort;
  muse(root: Root, signal: AbortSignal): Promise<MuseHookLease | null>;
  opencode(root: Root, signal: AbortSignal): Promise<OpenCodeServerLease | null>;
}

async function launcher(): Promise<RemoteCaptureLauncher | undefined> {
  try {
    const runtime = await loadH2aRuntime() as {
      readRemoteCaptureSelection?: ReadCaptureSelection;
      remoteCaptureLauncher?: RemoteCaptureLauncher;
    };
    const select = runtime.readRemoteCaptureSelection;
    return select ? createVerifiedCaptureLauncher(select.bind(runtime)) : runtime.remoteCaptureLauncher;
  } catch {
    return undefined;
  }
}

export async function readLauncherCaptureEvidence(target: ResolvedOpenTarget): Promise<readonly CaptureEvidence[]> {
  const runtime = await loadH2aRuntime() as {
    readRemoteCaptureEvidence?: RemoteCaptureLauncher["evidence"];
    remoteCaptureLauncher?: RemoteCaptureLauncher;
  };
  return runtime.readRemoteCaptureEvidence?.(target) ?? runtime.remoteCaptureLauncher?.evidence?.(target) ?? [];
}

const owner: RecordOwnerPort = async (root, cli, signal) => {
  const runtime = await launcher();
  signal.throwIfAborted();
  return runtime?.recordOwner ? runtime.recordOwner(root, cli, signal) : { state: "unsupported" };
};

function leased<T extends MuseHookLease | OpenCodeServerLease>(
  cli: Cli,
  lookup: (runtime: RemoteCaptureLauncher, root: Root, signal: AbortSignal) => Promise<T | null>,
  create: () => { adapter: Adapter; attach(lease: T): () => void }
): Adapter {
  async function prepare(root: Root, signal: AbortSignal) {
    const runtime = await launcher();
    signal.throwIfAborted();
    const lease = runtime && await lookup(runtime, root, signal);
    signal.throwIfAborted();
    if (!lease) return;
    const { adapter, attach } = create();
    return { adapter, detach: attach(lease) };
  }

  return {
    cli,
    async probe(root, prior, signal) {
      const port = await prepare(root, signal);
      if (!port) return { state: prior ? "changed" : "unsupported" };
      try { return await port.adapter.probe(root, prior, signal); }
      finally { port.detach(); }
    },
    async open(binding, signal): Promise<Source> {
      const port = await prepare(binding.root, signal);
      if (!port) throw new Error("Capture launcher unavailable");
      try {
        const source = await port.adapter.open(binding, signal);
        const detach = () => port.detach();
        if (signal.aborted) {
          await source.close();
          signal.throwIfAborted();
        }
        signal.addEventListener("abort", detach, { once: true });
        return {
          ...source,
          async close() {
            signal.removeEventListener("abort", detach);
            port.detach();
            await source.close();
          }
        };
      } catch (error) {
        port.detach();
        throw error;
      }
    }
  };
}

export const launcherAdapters = {
  gemini: createGeminiAdapter({ owner }),
  agy: createAgyAdapter({ owner }),
  muse: leased("muse", async (runtime, root, signal) => runtime.muse?.(root, signal) ?? null, createMuseAdapter),
  opencode: leased("opencode", async (runtime, root, signal) => runtime.opencode?.(root, signal) ?? null, createOpenCodeAdapter),
};
