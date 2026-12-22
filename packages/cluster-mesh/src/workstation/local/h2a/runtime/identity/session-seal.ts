import type { H2ASession } from "../../session.js";
import { signCanonical, verifyCanonical } from "../../signature.js";
import { observeProcess } from "../handover/admission.js";
import { canonicalAddress } from "../local-files/paths.js";
import { readKernelBootId } from "../local-files/presence.js";
import type { H2ASendSigner } from "../send.js";

/** Kernel facts that name one process launch: a pid alone can be recycled. */
export interface ProcessLaunch {
  readonly pid: number;
  readonly startTime: number;
  readonly bootId: string;
}

/** The launch a LOCAL row names, only while that exact process is alive here. */
export function liveProcessLaunch(session: H2ASession): ProcessLaunch | undefined {
  const { pid, startTime } = session, bootId = readKernelBootId();
  if (session.mirroredAt !== undefined || pid === undefined || startTime === undefined || bootId === undefined) return undefined;
  if ((session.bootId ?? bootId) !== bootId || observeProcess(pid).startTime !== startTime) return undefined;
  return { pid, startTime, bootId };
}

const sealBody = (session: H2ASession, launch: ProcessLaunch) => ({
  kind: "h2a.session-seal.v1", instance: session.instance, sessionId: session.sessionId,
  attachmentId: session.attachmentId!, ...launch
});

/** Sign a central-attached row with its own instance key. Anything unprovable stays unsealed. */
export function sealSession(session: H2ASession, signer: H2ASendSigner | undefined): H2ASession {
  if (!signer || session.attachmentId === undefined || canonicalAddress(signer.instance) !== canonicalAddress(session.instance)) return session;
  const startTime = session.startTime ?? (session.pid === undefined ? undefined : observeProcess(session.pid).startTime);
  const row = startTime === undefined ? session : { ...session, startTime }, launch = liveProcessLaunch(row);
  if (!launch) return session;
  // A key that cannot sign costs the seal, never the session.
  try { return { ...row, attachmentSeal: signCanonical(sealBody(row, launch), { by: row.instance, privateKeyPem: signer.privateKeyPem }) }; }
  catch { return session; }
}

/** The live launch this row proves with `publicKeyPem`, or undefined. */
export function sealedLaunch(session: H2ASession, publicKeyPem: string): ProcessLaunch | undefined {
  const seal = session.attachmentSeal, launch = seal && session.attachmentId !== undefined ? liveProcessLaunch(session) : undefined;
  return launch && seal!.by === session.instance && verifyCanonical(sealBody(session, launch), seal!, publicKeyPem) ? launch : undefined;
}
