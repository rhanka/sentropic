import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Root } from "../../../../conversation/adapters/contract.js";
import type { MuseHookLease } from "../../../../conversation/adapters/muse/hooks.js";
import type { CaptureEvidence } from "./capture-identity.js";
import type { ReadCaptureSelection } from "./capture-owner.js";
import type { ResolvedOpenTarget } from "./catalogue-watch.js";
import type { CapturePortsContext, LaunchTarget } from "./launch-context.js";
import { privateDirectory } from "./launch-install.js";
import { ownerAlive, readRegistration, registrationPath, sameTarget } from "./launch-registration.js";
import type { SelectionMetadata } from "./launch-selection.js";
import { requestCapture } from "./launch-wire.js";

export function createRemoteCapturePorts(context: CapturePortsContext) {
  async function locate(target: LaunchTarget, signal: AbortSignal) {
    signal.throwIfAborted();
    try {
      await privateDirectory(context.directory);
      const directory = registrationPath(context.directory, target);
      const receipt = await readRegistration(directory);
      if (!receipt?.complete || !sameTarget(target, receipt.target) || !await ownerAlive(receipt)) return null;
      return async (request: object, callSignal: AbortSignal) => {
        try {
          if (!await ownerAlive(receipt)) return null;
          return await requestCapture(context, join(directory, "r"), receipt.generation, receipt.owner.pid, request, callSignal);
        } catch {
          callSignal.throwIfAborted();
          return null;
        }
      };
    } catch {
      signal.throwIfAborted();
      return null;
    }
  }

  const readRemoteCaptureSelection: ReadCaptureSelection = async (root: Root, signal: AbortSignal) => {
    signal.throwIfAborted();
    const target = await context.targetForRoot(root).catch(() => null);
    signal.throwIfAborted();
    const request = target && await locate(target, signal);
    if (!request) return null;
    const selected = await request({ method: "selection" }, signal) as SelectionMetadata | null;
    if (!selected || !isDeepStrictEqual(root, selected.binding.root)) return null;
    const { bootId, binding, owner } = selected;
    const { cli: tool, sourceKey } = binding;
    const verify = async (signal: AbortSignal) =>
      (await request({ method: "verify", sourceKey }, signal)) === true;
    if (tool === "gemini" || tool === "agy") return owner ? { tool, bootId, owner: {
      ...owner,
      async authorize(signal) {
        const revision = await request({ method: "authorize", sourceKey }, signal);
        return typeof revision === "string" ? revision : null;
      },
    } } : null;
    if (tool === "muse") return { tool, bootId, lease: {
      binding, verify,
      async read(options, signal) {
        const reply = await request({ method: "muse", options, sourceKey }, signal) as Awaited<ReturnType<MuseHookLease["read"]>> | null;
        if (!reply) throw new Error("Muse capture ended");
        return reply;
      },
    } };
    if (tool === "opencode") return { tool, bootId, lease: {
      binding, verify,
      async get(path, signal) {
        const reply = await request({ method: "get", path, sourceKey }, signal) as { body: string; cursor: string | null } | null;
        if (!reply) throw new Error("OpenCode capture ended");
        return new Response(Buffer.from(reply.body, "base64"), {
          headers: reply.cursor === null ? {} : { "x-next-cursor": reply.cursor },
        });
      },
    } };
    return null;
  };

  const readRemoteCaptureEvidence = async (target: ResolvedOpenTarget): Promise<readonly CaptureEvidence[]> => {
    if (target.pid === undefined || target.startedAt === undefined) return [];
    const signal = AbortSignal.timeout(2000);
    const request = await locate(target as LaunchTarget, signal).catch(() => null);
    return (await request?.({ method: "evidence" }, signal).catch(() => null) as CaptureEvidence[] | null) ?? [];
  };

  async function deactivateRemoteCapture(target: LaunchTarget, signal: AbortSignal) {
    const request = await locate(target, signal);
    return await request?.({ method: "deactivate" }, signal) === true;
  }

  return { readRemoteCaptureSelection, readRemoteCaptureEvidence, deactivateRemoteCapture };
}
