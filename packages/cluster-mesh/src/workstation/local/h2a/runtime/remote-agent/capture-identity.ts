import { isDeepStrictEqual } from "node:util";
import { buildCaptureFacts, type SourceRefValue } from "../governance/authority-native.js";
import type { ResolvedOpenTarget } from "./catalogue-watch.js";

const bits = ["ptyBytes", "structuredDeltas", "completePermissionContext", "literalInput", "permissionResponse"] as const;
type Bit = typeof bits[number];
type State = "unavailable" | "contract-only" | "installed-qualified";
export type CaptureProjection = Readonly<Record<Bit, State>>;
export type CaptureWatch = { t: string; v: number; ch: number; sid: string };

interface ProcessIdentity {
  pid: number;
  startedAt: number;
  originAgentSessionId: string;
  threadId: string;
}

interface CaptureLaunch extends ProcessIdentity,
  Pick<ResolvedOpenTarget, "nativeId" | "socketPath" | "generation" | "incarnation"> {
  shareRevision: string;
  hostKind: "claude" | "codex";
  cliVersion: string;
  cliExecutableDigest: string;
  providerDialect: string;
  pluginIdentity: string | null;
  pluginVersion: string | null;
  pluginDigest: string | null;
  matrixDigest: string;
  capabilityRevision: number;
  sourceRef: SourceRefValue;
}

const decisions = ["allow-once", "allow-always", "deny"] as const;
interface Receipt {
  producerRef: string;
  receiptDigest: string;
  expiresAt: number;
  decisions?: readonly (typeof decisions[number])[];
}

// Trusted local adapter supplies the launch pins, independent live observation
// and current per-bit witnesses. Never accept these from a watch or presence.
export interface CaptureEvidence {
  launch: CaptureLaunch;
  observed: ProcessIdentity;
  capabilities: unknown;
  receipts: Partial<Record<Bit, Receipt>>;
}

export function projectCapture(target: ResolvedOpenTarget, shareRevision: string,
  { launch, observed, capabilities, receipts }: CaptureEvidence, now: number): CaptureProjection | null {
  if (launch.shareRevision !== shareRevision || typeof launch.threadId !== "string" || !launch.threadId.trim() ||
      !["claude", "codex"].includes(launch.hostKind)) return null;
  for (const key of ["nativeId", "socketPath", "generation", "incarnation", "pid", "startedAt"] as const)
    if (launch[key] !== target[key]) return null;
  for (const key of ["pid", "startedAt", "originAgentSessionId", "threadId"] as const)
    if (observed[key] !== launch[key]) return null;

  const facts = buildCaptureFacts(capabilities);
  for (const key of ["hostKind", "originAgentSessionId", "cliVersion", "cliExecutableDigest", "providerDialect",
    "pluginIdentity", "pluginVersion", "pluginDigest", "matrixDigest", "capabilityRevision", "sourceRef"] as const)
    if (!isDeepStrictEqual(facts[key], launch[key])) return null;

  const projection = {} as Record<Bit, State>;
  for (const key of bits) {
    const bit = (facts.bits as Record<Bit, Record<string, unknown>>)[key];
    if (bit.state === "installed-qualified") {
      const proof = receipts[key];
      if (!proof || !Number.isSafeInteger(proof.expiresAt) || !(now < proof.expiresAt) ||
          !bit.receiptDigest || bit.receiptDigest !== proof.receiptDigest || bit.producerRef !== proof.producerRef ||
          bit.sourceGap !== null || bit.cliVersion !== launch.cliVersion || bit.dialect !== launch.providerDialect ||
          bit.executableDigest !== launch.cliExecutableDigest || bit.pluginDigest !== launch.pluginDigest) return null;
      if (key === "permissionResponse" && (!Array.isArray(proof.decisions) ||
          !decisions.every(choice => proof.decisions?.includes(choice)))) return null;
    }
    projection[key] = bit.state as State;
  }
  return projection;
}
