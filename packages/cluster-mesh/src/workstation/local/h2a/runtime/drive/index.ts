/**
 * EVO-1 bilateral-discussion driver (signed terminal injection), slices E1a-E1c.
 *
 * Provides the signed sender path (`h2a drive`) and receiver gate (`h2a drive
 * receive`): a visible signed line `[h2a from=… sig=…] <instruction>`, an
 * `H2ADriver` chain (native/local-tmux/headless/auto), sender-side authority,
 * and receiver-side verify-before-act primitives. Host plugins wire the receive
 * gate into pre-action prompt hooks; remote crossing remains the stricter trust
 * boundary for E1d.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
// PORT-EDGE: inject (P8b)
import { getH2aEntrypointPath } from "../../inject-ports.js";

import { checkAgyTrustPrecheckSync, classifyCliCommand } from "../onboarding-core.js";

import type {
  H2AActorRegistration,
  H2AEnvelope,
  H2ASignature
} from "../../types.js";
import type { H2ALaunchContext } from "../../session.js";
import type { H2AReplayGuard } from "../../replay.js";
import { H2A_AUTHORITY_MATRIX, canSignArtifactKind } from "../../authority.js";
import { createReplayGuard } from "../../replay.js";
import { signCanonical, verifyCanonical } from "../../signature.js";

import type { ConsentReason, ConsentDecision } from "./consent.js";
import type { LocalStore } from "../local-files/store.js";
import { listPresence } from "../local-files/index.js";
import {
  defaultRelauncherRuntime,
  paneHasRecentHumanActivity,
  paneHasRecentHumanActivityAsync,
  tmuxTarget,
  tmuxSendSubmit,
  tmuxSendSubmitAsync,
  type RelauncherRuntime
} from "../drumbeat/relaunchers.js";

export interface H2ADriveInstructionPayload {
  readonly from: string;
  readonly to: string;
  readonly instruction: string;
  readonly nonce: string;
  readonly at: string;
}

export interface FormatSignedDriveInstructionOptions {
  readonly from: string;
  readonly to: string;
  readonly instruction: string;
  readonly privateKeyPem: string;
  readonly nonce?: string;
  readonly at?: string;
  readonly now?: () => number;
}

export interface ParsedSignedDriveInstruction {
  readonly payload: H2ADriveInstructionPayload;
  readonly signature: H2ASignature;
}

export type H2ADriveVerifyReason =
  | "malformed"
  | "no-public-key"
  | "bad-signature"
  | "invalid-timestamp"
  | "expired"
  | "future"
  | "replayed";

export type H2ADriveVerifyResult =
  | { readonly ok: true; readonly payload: H2ADriveInstructionPayload }
  | { readonly ok: false; readonly reason: H2ADriveVerifyReason };

export interface VerifySignedDriveInstructionOptions {
  readonly resolvePublicKeys: (instance: string) => readonly string[];
  readonly guard: H2AReplayGuard;
  readonly now?: number;
}

export type H2ADriveAuthorizeReason = "missing-registration" | ConsentReason;

export type H2ADriveAuthorizeResult =
  | ConsentDecision
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: H2ADriveAuthorizeReason };

export type H2ADriveAcceptReason =
  | H2ADriveVerifyReason
  | H2ADriveAuthorizeReason
  | "target-mismatch"
  | "inject-failed";

export type H2ADriveAcceptResult =
  | { readonly ok: true; readonly payload: H2ADriveInstructionPayload }
  | { readonly ok: false; readonly reason: H2ADriveAcceptReason };

export interface AcceptDriveInstructionOptions {
  readonly store: Pick<LocalStore, "findInstance" | "listInstanceKeys"> & Partial<Pick<LocalStore, "findDriveConsent" | "commitDriveConsentAdmission">>;
  readonly guard: H2AReplayGuard;
  readonly expectedTo?: string;
  readonly now?: number;
  readonly inject: (payload: H2ADriveInstructionPayload) => boolean | Promise<boolean>;
}

export const nativeGuards = ["controller-held", "recent-activity", "registry", "acquisition", "unavailable",
  "capture-unavailable", "modal", "pane-not-ready", "draft"] as const;
export type DriveGuard = typeof nativeGuards[number] | "helper-expired" | "helper-unknown" | "deferred" | "failed";

export interface H2ADriveRequest {
  /** A guarded refusal ends this attempt, even inside a nested chain. */
  readonly onGuard?: (guard: DriveGuard) => void;
  readonly to: string;
  readonly host?: string;
  readonly instructionLine: string;
  readonly launchContext?: H2ALaunchContext;
}

export interface H2ADriver {
  drive(request: H2ADriveRequest): boolean | Promise<boolean>;
}

export type H2ADriverKind = "logging" | "native" | "local-tmux" | "headless" | "auto";

export interface NativeBackchannelDriverOptions {
  /** Return undefined when this transport does not own the target, so legacy native backchannels may try. */
  readonly send?: (
    request: H2ADriveRequest
  ) => boolean | undefined | Promise<boolean | undefined>;
  readonly runtime?: RelauncherRuntime;
  readonly log?: (line: string) => void;
}

export interface DriverRuntimeOptions {
  readonly runtime?: RelauncherRuntime;
  readonly log?: (line: string) => void;
}

export interface DriveCommand {
  readonly file: string;
  readonly args: readonly string[];
  readonly cwd?: string;
}

export interface BuildHeadlessDriveCommandInput {
  readonly host?: string;
  readonly instructionLine: string;
  readonly cwd?: string;
}

export interface NativeDriveCommandInput {
  readonly to: string;
  readonly instructionLine: string;
  readonly host?: string;
  readonly launchContext?: H2ALaunchContext;
}

export type H2ADriveRemoteReason =
  | H2ADriveAcceptReason
  | "missing-line"
  | "payload-too-large";

export type H2ADriveRemoteResult =
  | {
      readonly ok: true;
      readonly from: string;
      readonly to: string;
      readonly instruction: string;
    }
  | { readonly ok: false; readonly reason: H2ADriveRemoteReason };

export interface RemoteDriveServerOptions {
  /** Local remote/sidecar instance that this injector is allowed to drive. */
  readonly to: string;
  /** Registry/key lookup used by the verify-before-inject gate. */
  readonly store: Pick<LocalStore, "findInstance" | "listInstanceKeys">;
  /** Called only after signature, freshness, target, and authority pass. */
  readonly inject: (
    payload: H2ADriveInstructionPayload,
    line: string
  ) => boolean | Promise<boolean>;
  /** Shared replay guard. Defaults to an in-memory guard for the service lifetime. */
  readonly guard?: H2AReplayGuard;
  /** POST endpoint path. Default `/h2a/drive`. */
  readonly path?: string;
  /** Reject bodies larger than this many bytes. Default 64 KiB. */
  readonly maxBodyBytes?: number;
  /** Clock source handed to the replay guard. Defaults to `Date.now`. */
  readonly now?: () => number;
}

export type RemoteDriveServerForStoreOptions = Omit<RemoteDriveServerOptions, "store">;

function randomNonce(): string {
  return randomBytes(12).toString("hex");
}

function driveReplayEnvelope(payload: H2ADriveInstructionPayload): H2AEnvelope {
  return {
    protocol: "sentropic.h2a",
    version: "0.1",
    id: `drive:${payload.from}:${payload.to}:${payload.nonce}`,
    type: "event",
    actor: { instance: payload.from, role: "AGENTS", scope: "scope:default" },
    target: { instance: payload.to },
    body: { kind: "drive.instruction" },
    createdAt: payload.at
  };
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function shellWord(value: string): string {
  return /^[A-Za-z0-9._:@/-]+$/.test(value) ? value : shellQuote(value);
}

function hostFromRequest(request: {
  readonly to?: string;
  readonly host?: string;
  readonly launchContext?: H2ALaunchContext;
}): string | undefined {
  if (request.host) return request.host;
  const toHost = request.to?.split(":", 1)[0];
  if (toHost) return toHost;
  const command = request.launchContext?.command ?? request.launchContext?.resumeCommand;
  return command?.trim().split(/\s+/, 1)[0];
}

function codexThreadId(launchContext: H2ALaunchContext | undefined): string | undefined {
  for (const command of [launchContext?.resumeCommand, launchContext?.command]) {
    if (!command) continue;
    const resume = /\bcodex\s+resume\s+([^\s]+)/.exec(command);
    if (resume) return resume[1];
    const short = /\bcodex\b[\s\S]*\s-r\s+([^\s]+)/.exec(command);
    if (short) return short[1];
    const long = /\bcodex\b[\s\S]*\s--resume\s+([^\s]+)/.exec(command);
    if (long) return long[1];
  }
  return undefined;
}

function claudeRemoteControlName(launchContext: H2ALaunchContext | undefined): string | undefined {
  for (const command of [launchContext?.command, launchContext?.resumeCommand]) {
    if (!command) continue;
    const spaced = /--remote-control\s+([^\s]+)/.exec(command);
    if (spaced) return spaced[1];
    const equals = /--remote-control=([^\s]+)/.exec(command);
    if (equals) return equals[1];
  }
  return undefined;
}

export function formatSignedDriveInstruction(
  options: FormatSignedDriveInstructionOptions
): string {
  const now = options.now?.() ?? Date.now();
  const payload: H2ADriveInstructionPayload = {
    from: options.from,
    to: options.to,
    instruction: options.instruction,
    nonce: options.nonce ?? randomNonce(),
    at: options.at ?? new Date(now).toISOString()
  };
  const signature = signCanonical(payload, {
    by: options.from,
    privateKeyPem: options.privateKeyPem
  });
  return `[h2a from=${payload.from} to=${payload.to} nonce=${payload.nonce} at=${payload.at} sig=${signature.value}] ${payload.instruction}`;
}

export function parseSignedDriveInstruction(
  line: string
): ParsedSignedDriveInstruction | undefined {
  const match = /^\[h2a ([^\]]+)\] ([\s\S]*)$/.exec(line);
  if (!match) return undefined;
  const attrs = new Map<string, string>();
  for (const part of match[1].split(" ")) {
    const idx = part.indexOf("=");
    if (idx <= 0) return undefined;
    attrs.set(part.slice(0, idx), part.slice(idx + 1));
  }
  const from = attrs.get("from");
  const to = attrs.get("to");
  const nonce = attrs.get("nonce");
  const at = attrs.get("at");
  const sig = attrs.get("sig");
  if (!from || !to || !nonce || !at || !sig) return undefined;
  return {
    payload: { from, to, instruction: match[2], nonce, at },
    signature: { by: from, alg: "ed25519", value: sig }
  };
}

export function verifySignedDriveInstruction(
  line: string,
  options: VerifySignedDriveInstructionOptions
): H2ADriveVerifyResult {
  const parsed = parseSignedDriveInstruction(line);
  if (!parsed) return { ok: false, reason: "malformed" };
  const publicKeys = options.resolvePublicKeys(parsed.payload.from);
  if (publicKeys.length === 0) return { ok: false, reason: "no-public-key" };
  const signatureOk = publicKeys.some((pem) =>
    verifyCanonical(parsed.payload, parsed.signature, pem)
  );
  if (!signatureOk) return { ok: false, reason: "bad-signature" };
  const replay = options.guard.accept(driveReplayEnvelope(parsed.payload), options.now);
  if (!replay.ok) {
    return { ok: false, reason: replay.reason ?? "replayed" };
  }
  return { ok: true, payload: parsed.payload };
}

export type H2ADriveReceiveReason =
  | H2ADriveVerifyReason
  | H2ADriveAuthorizeReason
  | "target-mismatch";

export type H2ADriveReceiveResult =
  | {
      readonly ok: true;
      readonly from: string;
      readonly to: string;
      readonly instruction: string;
    }
  | { readonly ok: false; readonly reason: H2ADriveReceiveReason };

export interface VerifyDriveOnReceiveOptions {
  readonly to: string;
  readonly guard: H2AReplayGuard;
  readonly now?: number;
}

function hasSharedScope(a: H2AActorRegistration, b: H2AActorRegistration): boolean {
  const bScopes = new Set(b.scopes);
  return a.scopes.some((scope) => bScopes.has(scope));
}

function canIssueMandate(reg: H2AActorRegistration): boolean {
  return reg.roles.some(
    (role) =>
      H2A_AUTHORITY_MATRIX.MANDATE.roles.includes(role) &&
      canSignArtifactKind(role, "MANDATE")
  );
}

export function authorizeDrive(
  store: Pick<LocalStore, "findInstance"> & Partial<Pick<LocalStore, "findDriveConsent">>,
  request: { readonly from: string; readonly to: string },
  options?: { now?: number }
): H2ADriveAuthorizeResult {
  const from = store.findInstance(request.from);
  const to = store.findInstance(request.to);
  if (!from || !to) return { ok: false, reason: "missing-registration" };
  if (request.from === request.to) return { ok: true };
  if (to.conductor === request.from || to.principal === request.from) return { ok: true };
  if (hasSharedScope(from, to) && canIssueMandate(from)) {
    return { ok: true };
  }
  if (store.findDriveConsent) {
    try { return store.findDriveConsent(request.from, request.to, options?.now).decision; }
    catch { return {ok:false,reason:"consent-unavailable"}; }
  }
  return { ok: false, reason: "unauthorized" };
}

export function verifyDriveOnReceive(
  store: Pick<LocalStore, "findInstance" | "listInstanceKeys"> & Partial<Pick<LocalStore, "findDriveConsent" | "commitDriveConsentAdmission">>,
  line: string,
  options: VerifyDriveOnReceiveOptions
): H2ADriveReceiveResult {
  const parsed = parseSignedDriveInstruction(line);
  if (!parsed) return { ok: false, reason: "malformed" };
  if (parsed.payload.to !== options.to) {
    return { ok: false, reason: "target-mismatch" };
  }
  const verified = verifySignedDriveInstruction(line, {
    resolvePublicKeys: (instance) => store.listInstanceKeys(instance),
    guard: options.guard,
    now: options.now
  });
  if (!verified.ok) return verified;
  const auth = authorizeDrive(store, {
    from: verified.payload.from,
    to: verified.payload.to
  }, {now:options.now});
  if (!auth.ok) return auth;
  if ("via" in auth) {
    const admission = store.commitDriveConsentAdmission?.(verified.payload, parsed.signature, options.now);
    if (!admission) return {ok:false,reason:"consent-unavailable"};
    if (!admission.ok) return admission;
  }
  return {
    ok: true,
    from: verified.payload.from,
    to: verified.payload.to,
    instruction: verified.payload.instruction
  };
}

export async function acceptDriveInstruction(
  line: string,
  options: AcceptDriveInstructionOptions
): Promise<H2ADriveAcceptResult> {
  const parsed = parseSignedDriveInstruction(line);
  if (!parsed) return { ok: false, reason: "malformed" };
  if (options.expectedTo !== undefined && parsed.payload.to !== options.expectedTo) {
    return { ok: false, reason: "target-mismatch" };
  }

  const verified = verifySignedDriveInstruction(line, {
    resolvePublicKeys: (instance) => options.store.listInstanceKeys(instance),
    guard: options.guard,
    now: options.now
  });
  if (!verified.ok) return verified;

  const authorized = authorizeDrive(options.store, {
    from: verified.payload.from,
    to: verified.payload.to
  }, { now: options.now });
  if (!authorized.ok) return authorized;
  if ("via" in authorized) {
    const admission = options.store.commitDriveConsentAdmission?.(verified.payload, parsed.signature, options.now);
    if (!admission) return {ok:false,reason:"consent-unavailable"};
    if (!admission.ok) return admission;
  }

  const injected = await options.inject(verified.payload);
  if (!injected) return { ok: false, reason: "inject-failed" };
  return { ok: true, payload: verified.payload };
}

export function loggingDriver(log: (line: string) => void = () => undefined): H2ADriver {
  return {
    drive(request) {
      log(`drive[logging]: ${request.to} <= ${request.instructionLine}`);
      return true;
    }
  };
}

export function nativeBackchannelDriver(
  options: NativeBackchannelDriverOptions = {}
): H2ADriver {
  const runtime = options.runtime ?? defaultRelauncherRuntime;
  return {
    drive(request) {
      const finish = (ok: boolean): boolean => {
        options.log?.(`drive[native]: ${request.to} (${ok ? "ok" : "failed"})`);
        return ok;
      };
      const fallback = (): boolean | Promise<boolean> => {
        const command = nativeDriveCommand(request);
        if (!command) {
          options.log?.(`drive[native]: no native backchannel for ${request.to}`);
          return false;
        }
        return runtime.runAsync
          ? runtime.runAsync(command[0], command.slice(1)).then(finish)
          : finish(runtime.run(command[0], command.slice(1)));
      };
      const injected = options.send?.(request);
      if (injected !== undefined) {
        if (typeof (injected as Promise<boolean | undefined>).then === "function") {
          return (injected as Promise<boolean | undefined>).then(
            (result) => result ?? fallback(),
          );
        }
        return injected as boolean;
      }
      return fallback();
    }
  };
}

export function nativeDriveCommand(
  input: NativeDriveCommandInput
): readonly string[] | undefined {
  const host = hostFromRequest(input);
  if (host === "codex") {
    const threadId = codexThreadId(input.launchContext);
    if (!threadId) return undefined;
    const request = JSON.stringify({
      id: "h2a-drive",
      method: "turn/start",
      params: {
        threadId,
        input: [{ type: "text", text: input.instructionLine }]
      }
    });
    return [
      "sh",
      "-lc",
      `printf '%s\\n' ${shellQuote(request)} | codex app-server proxy`
    ];
  }
  if (host === "claude") {
    const remote = claudeRemoteControlName(input.launchContext);
    if (!remote) return undefined;
    return [
      "sh",
      "-lc",
      `claude --remote-control ${shellWord(remote)} --brief -p ${shellQuote(input.instructionLine)}`
    ];
  }
  if (host === "gemini") {
    const command = input.launchContext?.command ?? input.launchContext?.resumeCommand ?? "";
    if (!/\bgemini\b/.test(command) || !/\s--acp\b/.test(` ${command}`)) return undefined;
    const request = JSON.stringify({
      jsonrpc: "2.0",
      id: "h2a-drive",
      method: "turn/start",
      params: { input: input.instructionLine }
    });
    return ["sh", "-lc", `printf '%s\\n' ${shellQuote(request)} | gemini --acp`];
  }
  return undefined;
}

export function localTmuxDriver(options: DriverRuntimeOptions = {}): H2ADriver {
  const runtime = options.runtime ?? defaultRelauncherRuntime;
  const draftHolds = new Set<string>();
  return {
    drive(request) {
      const tmux = request.launchContext?.tmux;
      if (!tmux) return false;
      const target = tmuxTarget(tmux);
      const profile = request.host ?? (request.launchContext?.command ? classifyCliCommand(request.launchContext.command) : undefined);
      const submitOpts = { ...(profile && profile !== "unknown" ? { profile } : {}), mode: "cli-input" as const,
        onGuard: request.onGuard, draftHolds };
      if (runtime.runAsync || runtime.captureAsync) {
        return (async () => {
          if (await paneHasRecentHumanActivityAsync(runtime, target)) {
            request.onGuard?.("recent-activity");
            options.log?.(`drive[local-tmux]: ${request.to} -> ${target} DEFERRED (human active in pane)`);
            return false;
          }
          const ok = await tmuxSendSubmitAsync(runtime, target, request.instructionLine, submitOpts);
          options.log?.(`drive[local-tmux]: ${request.to} -> ${target} (${ok ? "ok" : "failed"})`);
          return ok;
        })();
      }
      // Don't clobber a human mid-type: if a client attached to this pane's
      // session was active within the defer window, DEFER (return false). The
      // inbox-wake dispatcher re-fires each tick while the inbox is non-empty,
      // so the wake lands as soon as the human pauses/submits — the message is
      // never lost. A failed activity probe preserves any unexpired hold.
      if (paneHasRecentHumanActivity(runtime, target)) {
        request.onGuard?.("recent-activity");
        options.log?.(
          `drive[local-tmux]: ${request.to} -> ${target} DEFERRED (human active in pane)`
        );
        return false;
      }
      // shared submit path: literal text + separate Enter(s) (see tmuxSendSubmit).
      const ok = tmuxSendSubmit(runtime, target, request.instructionLine, submitOpts);
      options.log?.(`drive[local-tmux]: ${request.to} -> ${target} (${ok ? "ok" : "failed"})`);
      return ok;
    }
  };
}

// PORT-EDGE: inject (P8b): default bin is the registered host entrypoint.
export function buildHeadlessDriveCommand(
  input: BuildHeadlessDriveCommandInput,
  bin = getH2aEntrypointPath(),
): (DriveCommand & { readonly input?: string }) | undefined {
  switch (input.host) {
    case "codex":
      return {
        file: "codex",
        args: ["exec", input.instructionLine],
        ...(input.cwd ? { cwd: input.cwd } : {})
      };
    case "claude":
      return {
        file: "claude",
        args: ["-p", input.instructionLine],
        ...(input.cwd ? { cwd: input.cwd } : {})
      };
    case "gemini":
      return {
        file: "gemini",
        args: ["-p", input.instructionLine],
        ...(input.cwd ? { cwd: input.cwd } : {})
      };
    case "agy": {
      if (!existsSync(bin)) return undefined;
      const cwd = input.cwd ?? process.cwd();
      return {
        file: process.execPath,
        args: [
          bin,
          "run",
          "agy",
          cwd,
          "--headless",
          "--no-attach",
          "--background",
          "--prompt-stdin",
          "--no-h2a",
          "--json",
          "--name",
          `drive-${randomUUID().slice(0, 8)}`,
        ],
        input: input.instructionLine,
        ...(input.cwd ? { cwd: input.cwd } : {})
      };
    }
    default:
      return undefined;
  }
}

export function headlessDriver(options: DriverRuntimeOptions = {}): H2ADriver {
  const runtime = options.runtime ?? defaultRelauncherRuntime;
  return {
    drive(request) {
      const cwd = request.launchContext?.cwd;
      const isAgy =
        request.host === "agy" ||
        (request.launchContext?.command !== undefined &&
          classifyCliCommand(request.launchContext.command) === "agy");
      if (isAgy) {
        if (!cwd) {
          options.log?.(`drive[headless]: refusing agy launch without cwd for ${request.to}`);
          return false;
        }
        try {
          checkAgyTrustPrecheckSync({ cwd });
        } catch (err) {
          options.log?.(`drive[headless]: agy precheck refused for ${request.to}: ${(err as Error).message}`);
          return false;
        }
        const agyCommand = buildHeadlessDriveCommand({
          host: "agy",
          instructionLine: request.instructionLine,
          cwd,
        });
        if (!agyCommand) return false;
        const ok = runtime.spawnDetached(agyCommand, { cwd });
        options.log?.(`drive[headless]: ${request.to} -> h2a run agy (${ok ? "spawned" : "failed"})`);
        return ok;
      }
      const fallbackCmd = request.launchContext?.command;
      if (
        !request.host &&
        fallbackCmd !== undefined &&
        classifyCliCommand(fallbackCmd) === "unknown"
      ) {
        return false;
      }
      const command =
        buildHeadlessDriveCommand({
          host: request.host,
          instructionLine: request.instructionLine,
          cwd
        }) ??
        (fallbackCmd
          ? `${fallbackCmd} ${shellQuote(request.instructionLine)}`
          : undefined);
      if (!command) return false;
      const ok = runtime.spawnDetached(command, { cwd });
      options.log?.(`drive[headless]: ${request.to} -> detached (${ok ? "spawned" : "failed"})`);
      return ok;
    }
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function remoteDriveRejectionStatus(reason: H2ADriveRemoteReason): number {
  switch (reason) {
    case "malformed":
    case "missing-line":
    case "invalid-timestamp":
      return 400;
    case "no-public-key":
    case "bad-signature":
      return 401;
    case "missing-registration":
    case "unauthorized":
    case "consent-pending":
    case "consent-refused":
    case "consent-expired":
    case "consent-revoked":
    case "consent-invalid":
    case "consent-principal-unavailable":
    case "target-mismatch":
      return 403;
    case "replayed":
      return 409;
    case "expired":
    case "future":
      return 422;
    case "consent-unavailable":
      return 503;
    case "inject-failed":
      return 502;
    case "payload-too-large":
      return 413;
    default:
      return 400;
  }
}

export function createRemoteDriveServer(options: RemoteDriveServerOptions): Server {
  const guard = options.guard ?? createReplayGuard();
  const path = options.path ?? "/h2a/drive";
  const maxBodyBytes = options.maxBodyBytes ?? 64 * 1024;

  return createServer((req, res) => {
    const respond = (status: number, body: H2ADriveRemoteResult | { ok: false; error: string }): void => {
      const payload = JSON.stringify(body);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(payload);
    };

    const url = req.url ?? "";
    if (url.split("?")[0] !== path) {
      respond(404, { ok: false, error: "not-found" });
      return;
    }
    if (req.method !== "POST") {
      res.setHeader("allow", "POST");
      respond(405, { ok: false, error: "method-not-allowed" });
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let aborted = false;
    req.on("data", (chunk: Buffer) => {
      if (aborted) return;
      total += chunk.length;
      if (total > maxBodyBytes) {
        aborted = true;
        respond(remoteDriveRejectionStatus("payload-too-large"), {
          ok: false,
          reason: "payload-too-large"
        });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", async () => {
      if (aborted) return;
      let payload: unknown;
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        respond(remoteDriveRejectionStatus("malformed"), { ok: false, reason: "malformed" });
        return;
      }
      if (!isRecord(payload) || typeof payload.line !== "string") {
        respond(remoteDriveRejectionStatus("missing-line"), {
          ok: false,
          reason: "missing-line"
        });
        return;
      }

      let result: H2ADriveAcceptResult;
      try {
        result = await acceptDriveInstruction(payload.line, {
          store: options.store,
          guard,
          expectedTo: options.to,
          now: options.now?.(),
          inject: (drivePayload) => options.inject(drivePayload, payload.line as string)
        });
      } catch {
        result = { ok: false, reason: "inject-failed" };
      }
      if (!result.ok) {
        respond(remoteDriveRejectionStatus(result.reason), {
          ok: false,
          reason: result.reason
        });
        return;
      }
      respond(202, {
        ok: true,
        from: result.payload.from,
        to: result.payload.to,
        instruction: result.payload.instruction
      });
    });
  });
}

export function remoteDriveServerForStore(
  store: Pick<LocalStore, "findInstance" | "listInstanceKeys"> & Partial<Pick<LocalStore, "findDriveConsent" | "commitDriveConsentAdmission">>,
  options: RemoteDriveServerForStoreOptions
): Server {
  return createRemoteDriveServer({ ...options, store });
}

export function chainDriver(...drivers: readonly H2ADriver[]): H2ADriver {
  return {
    drive(request) {
      let stopped = false;
      const onGuard = (guard: DriveGuard) => {
        stopped = true;
        request.onGuard?.(guard);
      };
      const attempt = (index: number): boolean | Promise<boolean> => {
        const driver = drivers[index];
        if (!driver || stopped) return false;
        const result = driver.drive({ ...request, onGuard });
        const next = (ok: boolean) => ok || attempt(index + 1);
        return typeof result === "boolean" ? next(result) : result.then(next);
      };
      return attempt(0);
    }
  };
}

/**
 * Return the most-recently-heartbeated launch context recorded for `instance`
 * in the local presence store under `root`. Used to supply `launchContext` to
 * drivers (e.g. local-tmux) that need to know the agent's tmux pane.
 */
export function latestLaunchContext(root: string, instance: string): H2ALaunchContext | undefined {
  return listPresence(root)
    .filter((session) => session.instance === instance && session.launchContext)
    .sort((a, b) => Date.parse(b.heartbeatAt) - Date.parse(a.heartbeatAt))[0]?.launchContext;
}

/**
 * Auto-detect the tmux pane this process runs in, as a launch context, so an
 * agent launched inside a tmux pane becomes wakeable WITHOUT any launcher
 * config: `mcp-serve` is spawned as the agent's MCP server and inherits the
 * agent's `$TMUX_PANE`, so it can record its own pane in presence at auto-open.
 * The local-tmux driver then targets that pane (`tmux send-keys -t %id`, a valid
 * pane-id target — the session field is unused when no window is set). Returns
 * undefined when not under tmux (e.g. a plain terminal), so wake gracefully
 * no-ops there.
 */
export function detectTmuxLaunchContext(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
  command = "h2a mcp-serve"
): H2ALaunchContext | undefined {
  const pane = env.TMUX_PANE;
  if (!pane || !env.TMUX) return undefined;
  return { cwd, command, tmux: { session: "", pane } };
}

/** Detect the owning native terminal published by `startNativeH2aSidecar`. */
export function detectNativePtyLaunchContext(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
  command = "h2a mcp-serve"
): H2ALaunchContext | undefined {
  const session = env.H2A_NATIVE_PTY_SESSION;
  if (!session) return undefined;
  const cliPid = Number(env.H2A_NATIVE_PRESENCE_PID);
  return { cwd, command, nativePty: {
    session,
    ...(Number.isSafeInteger(cliPid) && cliPid > 0 ? { cliPid } : {})
  } };
}

/** Native ownership is authoritative even when the parent inherited `$TMUX`. */
export function detectLocalLaunchContext(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
  command = "h2a mcp-serve"
): H2ALaunchContext | undefined {
  return detectNativePtyLaunchContext(env, cwd, command) ??
    detectTmuxLaunchContext(env, cwd, command);
}
