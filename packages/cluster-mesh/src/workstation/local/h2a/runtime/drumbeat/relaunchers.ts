/**
 * Drumbeat relauncher adapters (DEC-091, slice D3). D2 shipped the dumb daemon
 * + the `H2ARelauncher` interface with only a logging adapter; D3 supplies the
 * two **local** adapters that actually revive a stalled agent:
 *
 * - **local-tmux**: `tmux send-keys` the resume/launch command into the pane
 *   captured at launch (DEC-085 `launchContext.tmux`). The natural revive for a
 *   user-local agent — it lands back in its original terminal.
 * - **headless**: detached background respawn of the captured command + a
 *   notification (the PRINCIPAL escalation is wired fully in D7).
 *
 * `chainRelauncher` composes them (try tmux, fall back to headless) — the
 * "local-tmux adapter + headless fallback" of D3. The actual process I/O is
 * behind an injectable `RelauncherRuntime` so the adapters are unit-testable
 * with no real tmux or child processes. The remote adapter is D4.
 */

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
// PORT-EDGE: inject (P8b)
import { tryGetH2aEntrypointPath } from "../../inject-ports.js";

import {
  checkAgyTrustPrecheckSync,
  classifyCliCommand,
  guardPaneBeforeAutomatedInput,
  type PaneGuardMode,
} from "../onboarding-core.js";

import type {
  H2AActorRef,
  H2AEnvelope
} from "../../types.js";
import type { H2ADrumbeatResumeBody } from "../../drumbeat-resume.js";
import { H2A_DRUMBEAT_RESUME_BODY_KIND } from "../../drumbeat-resume.js";
import { createEnvelope } from "../../envelope.js";

import { createLocalStore } from "../local-files/store.js";
import {
  sendRemoteEnvelope,
  type SendRemoteOptions,
  type SendRemoteResult
} from "../remote/client.js";
import type { H2ADrumbeatFinding } from "./scan.js";
import type { H2ARelauncher } from "./watch.js";
import { recordInjectionBestEffort } from "./injection-ledger.js";
import { deferTmuxActivity, H2A_WAKE_DEFER_ACTIVITY_DEFAULT_MS } from "./tmux-activity.js";
import { detectComposerDraft } from "../composer-draft.js";

/** Process I/O the adapters need — injected so tests supply a fake. */
export interface RelauncherRuntime {
  /** Run a foreground command; return true on exit code 0. */
  run(file: string, args: readonly string[]): boolean;
  /** Async foreground command; return true on exit code 0. */
  runAsync?(file: string, args: readonly string[]): Promise<boolean>;
  /** Spawn a detached background process; return true if it started. */
  spawnDetached(
    command: string | { file: string; args: readonly string[]; cwd?: string; input?: string },
    options: { cwd?: string }
  ): boolean;
  /** Run a command and return its stdout (undefined on failure). For probes. */
  capture?(file: string, args: readonly string[]): string | undefined;
  /** Async command returning stdout (undefined on failure). */
  captureAsync?(file: string, args: readonly string[]): Promise<string | undefined>;
  /** Optional side-channel note (relances are observable). */
  notify?(line: string): void;
}

/** Run a foreground child process asynchronously with SIGTERM -> SIGKILL timeout enforcement. */
export function runCommandAsync(
  file: string, args: readonly string[],
  options: { readonly env?: NodeJS.ProcessEnv; readonly timeoutMs?: number; readonly killGraceMs?: number; readonly captureStdout?: boolean } = {},
): Promise<{ readonly status: number | null; readonly stdout: string; readonly timedOut: boolean }> {
  const { env, timeoutMs = 5_000, killGraceMs = 500, captureStdout = false } = options;
  return new Promise((resolve) => {
    let settled = false, timedOut = false, killFired = false, closed = false, stdout = "";
    let timer: ReturnType<typeof setTimeout> | undefined, killTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (status: number | null) => {
      if (settled) return;
      settled = true; clearTimeout(timer); clearTimeout(killTimer);
      resolve({ status: timedOut ? null : status, stdout, timedOut });
    };
    let child: ReturnType<typeof spawn>;
    try { child = spawn(file, [...args], { stdio: ["ignore", captureStdout ? "pipe" : "ignore", "ignore"], env, detached: process.platform !== "win32" }); }
    catch { finish(null); return; }
    const signalChild = (sig: NodeJS.Signals) => {
      if (child.pid !== undefined && process.platform !== "win32") { try { process.kill(-child.pid, sig); return; } catch { /* fall back */ } }
      try { child.kill(sig); } catch { /* already exited */ }
    };
    const groupAlive = () => { try { return child.pid !== undefined && process.platform !== "win32" && (process.kill(-child.pid, 0), true); } catch { return false; } };
    if (captureStdout && child.stdout) { child.stdout.setEncoding("utf8"); child.stdout.on("data", (c: string) => { stdout += c; }); }
    child.once("error", () => finish(null));
    child.once("close", (code) => { closed = true; if (!timedOut || killFired || !groupAlive()) finish(code); });
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true; signalChild("SIGTERM");
        killTimer = setTimeout(() => { killFired = true; signalChild("SIGKILL"); child.stdout?.destroy(); if (closed) finish(null); }, killGraceMs);
        killTimer.unref();
      }, timeoutMs);
      timer.unref();
    }
  });
}

/** Bind process I/O to an attachment without changing the daemon environment. */
export const createRelauncherRuntime = (env?: NodeJS.ProcessEnv): RelauncherRuntime => ({
  run(file, args) {
    const res = spawnSync(file, [...args], { stdio: "ignore", env });
    return res.status === 0;
  },
  capture(file, args) {
    try {
      const res = spawnSync(file, [...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        env
      });
      return res.status === 0 ? res.stdout : undefined;
    } catch {
      return undefined;
    }
  },
  spawnDetached(command, options) {
    try {
      const hasInput = typeof command !== "string" && command.input !== undefined;
      const child =
        typeof command === "string"
          ? spawn(command, {
              cwd: options.cwd,
              shell: true,
              detached: true,
              stdio: "ignore",
              env
            })
          : spawn(command.file, [...command.args], {
              cwd: command.cwd ?? options.cwd,
              detached: true,
              stdio: [hasInput ? "pipe" : "ignore", "ignore", "ignore"],
              env
            });
      if (hasInput && child.stdin) {
        child.stdin.on("error", () => {});
        child.stdin.end((command as { input?: string }).input);
      }
      child.unref();
      return child.pid !== undefined;
    } catch {
      return false;
    }
  }
});

export const createAsyncRelauncherRuntime = (env?: NodeJS.ProcessEnv, options: { readonly timeoutMs?: number; readonly killGraceMs?: number } = {}): RelauncherRuntime => ({
  run() { throw new Error("synchronous run() is unsupported on async RelauncherRuntime"); },
  async runAsync(file, args) { return (await runCommandAsync(file, args, { ...options, env })).status === 0; },
  async captureAsync(file, args) { const r = await runCommandAsync(file, args, { ...options, env, captureStdout: true }); return r.status === 0 ? r.stdout : undefined; },
  spawnDetached: createRelauncherRuntime(env).spawnDetached,
});

export const defaultRelauncherRuntime: RelauncherRuntime = createRelauncherRuntime();

interface RelauncherCommonOptions {
  runtime?: RelauncherRuntime;
  log?: (line: string) => void;
}

const deferredRelaunchers = new WeakSet<H2ARelauncher>();

function markDeferred(relauncher: H2ARelauncher, deferred: boolean): void {
  if (deferred) {
    deferredRelaunchers.add(relauncher);
  } else {
    deferredRelaunchers.delete(relauncher);
  }
}

export type RemoteEndpointResolver = (
  instance: string
) => string | undefined | Promise<string | undefined>;

export type RemoteEnvelopeSender = (
  url: string,
  envelope: H2AEnvelope<H2ADrumbeatResumeBody>,
  options: SendRemoteOptions
) => Promise<SendRemoteResult>;

export interface RemoteRelauncherOptions {
  /** Store root used by the default endpoint resolver. */
  root?: string;
  /** Actor placed on the resume envelope and used as the signature signer. */
  actor: H2AActorRef;
  /** Signer's ed25519 private-key PEM. */
  privateKeyPem: string;
  /** Resolve the target instance to its remote endpoint. Defaults to registry lookup. */
  resolveEndpoint?: RemoteEndpointResolver;
  /** Transport override for tests. Defaults to sendRemoteEnvelope. */
  sendImpl?: RemoteEnvelopeSender;
  /** Clock source for deterministic tests. */
  now?: () => number;
  log?: (line: string) => void;
}

/**
 * Build a tmux target-pane spec from a captured `launchContext.tmux`. With a
 * window it is `session:window.pane`; otherwise the pane is assumed to be a
 * unique tmux pane id (`%N`, captured via `#{pane_id}` by the D6 plugins) and
 * targeted directly.
 */
export function tmuxTarget(t: { session: string; window?: string; pane: string }): string {
  return t.window !== undefined ? `${t.session}:${t.window}.${t.pane}` : t.pane;
}

function parseTmuxSessionTarget(target: string): string | undefined {
  const clean = target.startsWith("=") ? target.slice(1) : target;
  if (!clean || clean.startsWith("%") || clean.startsWith("@") || clean.startsWith("$")) return undefined;
  const colon = clean.indexOf(":");
  return (colon === -1 ? clean : clean.slice(0, colon)) || undefined;
}

function resolveTmuxSessionNameForSubmit(runtime: Partial<Pick<RelauncherRuntime, "capture">>, target: string): string | undefined {
  const parsed = parseTmuxSessionTarget(target);
  if (parsed || !runtime.capture) return parsed;
  return runtime.capture("tmux", ["display-message", "-p", "-t", target, "#{session_name}"])?.trim() || undefined;
}

/**
 * Type `text` into a tmux pane AND submit it. Sends the text literally (`-l`, so
 * spaces / special chars aren't interpreted as tmux key names) then Enter as a
 * SEPARATE send-keys. A combined `send-keys "text" Enter` (or one without `-l`)
 * leaves the line in the input but **never commits** on modern TUIs
 * (codex/claude) — the bug behind "the line is written but no Enter fires". A
 * second Enter covers TUIs that buffer the first. The single shared submit path
 * for both the drumbeat relauncher and the EVO-1 wake/drive local-tmux driver.
 */
function resolveTmuxProfileForSubmit(
  runtime: Partial<Pick<RelauncherRuntime, "capture">>,
  sessionName: string | undefined,
): string | undefined {
  if (!runtime.capture || !sessionName) return undefined;
  const raw = runtime.capture("tmux", ["show-options", "-t", sessionName, "-v", "@profile"]);
  const profile = raw?.trim();
  return profile ? profile : undefined;
}

type SubmitOptions = {
  readonly profile?: string;
  readonly mode?: PaneGuardMode;
  readonly onGuard?: ((guard: "modal" | "capture-unavailable" | "pane-not-ready" | "draft") => void) | undefined;
  readonly draftHolds?: Set<string>;
};

function paneAllowsSubmit(target: string, capture: string | undefined, profile: string | undefined, options?: SubmitOptions) {
  const guard = guardPaneBeforeAutomatedInput(capture, profile, options?.mode ?? "cli-input");
  const draft = detectComposerDraft(capture, profile === "agent" ? undefined : profile);
  const veto = options?.mode !== "shell-relaunch" && capture !== undefined && (guard.ok || !guard.modal)
    && (draft === "occupied" || (draft !== "clear" && options?.draftHolds?.has(target)));
  if (veto) {
    options?.draftHolds?.add(target);
    options?.onGuard?.("draft");
  } else if (!guard.ok) {
    options?.onGuard?.(guard.modal ? "modal" : capture === undefined ? "capture-unavailable" : "pane-not-ready");
  } else {
    options?.draftHolds?.delete(target);
  }
  return guard.ok && !veto;
}

export function tmuxSendSubmit(
  runtime: Pick<RelauncherRuntime, "run"> & Partial<Pick<RelauncherRuntime, "capture">>,
  target: string,
  text: string,
  options?: SubmitOptions,
): boolean {
  const sessionName = resolveTmuxSessionNameForSubmit(runtime, target);
  const profile = options?.profile ?? resolveTmuxProfileForSubmit(runtime, sessionName);
  if (typeof runtime.capture === "function") {
    const capture = runtime.capture("tmux", ["capture-pane", "-p", "-t", target]);
    if (!paneAllowsSubmit(target, capture, profile, options)) return false;
  } else if (profile === "agy" || options?.draftHolds?.has(target)) {
    options?.onGuard?.("capture-unavailable");
    return false;
  }
  if (sessionName) {
    recordInjectionBestEffort(`tmux:${sessionName}`, text);
  }
  if (!runtime.run("tmux", ["send-keys", "-t", target, "-l", text])) return false;
  const enter1 = runtime.run("tmux", ["send-keys", "-t", target, "Enter"]);
  const enter2 = runtime.run("tmux", ["send-keys", "-t", target, "Enter"]);
  return enter1 && enter2;
}

const asyncCapture = (rt: Partial<Pick<RelauncherRuntime, "capture" | "captureAsync">>) =>
  rt.captureAsync ?? (rt.capture ? (f: string, a: readonly string[]) => Promise.resolve(rt.capture!(f, a)) : undefined);

/** Async tmux submit for non-blocking central/wake drivers. */
export async function tmuxSendSubmitAsync(
  runtime: Pick<RelauncherRuntime, "run"> & Partial<Pick<RelauncherRuntime, "runAsync" | "capture" | "captureAsync">>,
  target: string, text: string, options?: SubmitOptions,
): Promise<boolean> {
  const cap = asyncCapture(runtime), run = runtime.runAsync ?? ((f: string, a: readonly string[]) => Promise.resolve(runtime.run(f, a)));
  const resolveSession = async () => parseTmuxSessionTarget(target) ?? (cap ? (await cap("tmux", ["display-message", "-p", "-t", target, "#{session_name}"]))?.trim() || undefined : undefined);
  const sessionName = await resolveSession();
  const profile = options?.profile ?? (sessionName && cap
    ? (await cap("tmux", ["show-options", "-t", sessionName, "-v", "@profile"]))?.trim() || undefined
    : undefined);
  if (cap) {
    const capture = await cap("tmux", ["capture-pane", "-p", "-t", target]);
    if (!paneAllowsSubmit(target, capture, profile, options)) return false;
  } else if (profile === "agy" || options?.draftHolds?.has(target)) {
    return paneAllowsSubmit(target, undefined, profile, options);
  }
  if (sessionName) recordInjectionBestEffort(`tmux:${sessionName}`, text);
  if (!(await run("tmux", ["send-keys", "-t", target, "-l", text]))) return false;
  const enter1 = await run("tmux", ["send-keys", "-t", target, "Enter"]);
  const enter2 = await run("tmux", ["send-keys", "-t", target, "Enter"]);
  return enter1 && enter2;
}

export { H2A_WAKE_DEFER_ACTIVITY_DEFAULT_MS };

/** Keep a recent activity hold even when a subsequent tmux probe fails. */
export function paneHasRecentHumanActivity(
  runtime: Pick<RelauncherRuntime, "capture">,
  target: string,
  opts: { now?: number; windowMs?: number } = {}
): boolean {
  const sessionRaw = runtime.capture?.("tmux", [
    "display-message",
    "-p",
    "-t",
    target,
    "#{session_name}"
  ]);
  const session = sessionRaw?.trim();
  const clientsRaw = session ? runtime.capture?.("tmux", [
    "list-clients",
    "-t",
    `=${session}`,
    "-F",
    "#{client_activity}"
  ]) : undefined;
  return deferTmuxActivity(runtime, target, clientsRaw, opts);
}

/** Async version of `paneHasRecentHumanActivity` for non-blocking wake drivers. */
export async function paneHasRecentHumanActivityAsync(
  runtime: Partial<Pick<RelauncherRuntime, "capture" | "captureAsync">>,
  target: string, opts: { now?: number; windowMs?: number } = {},
): Promise<boolean> {
  const cap = asyncCapture(runtime);
  const session = (await cap?.("tmux", ["display-message", "-p", "-t", target, "#{session_name}"]))?.trim();
  const clients = session
    ? await cap?.("tmux", ["list-clients", "-t", `=${session}`, "-F", "#{client_activity}"])
    : undefined;
  return deferTmuxActivity(runtime, target, clients, opts);
}

/** Revive a stalled agent by sending its resume/launch command into its pane. */
export function localTmuxRelauncher(options: RelauncherCommonOptions = {}): H2ARelauncher {
  const runtime = options.runtime ?? defaultRelauncherRuntime;
  const relauncher: H2ARelauncher = {
    relance(finding: H2ADrumbeatFinding): boolean {
      markDeferred(relauncher, false);
      const lc = finding.launchContext;
      if (!lc?.tmux) return false; // not a tmux-launched agent — let the chain fall through
      const command = lc.resumeCommand ?? lc.command;
      const cls = classifyCliCommand(command);
      if (cls === "unknown") {
        options.log?.(`drumbeat[local-tmux]: refusing unclassified relaunch command for ${finding.instance}`);
        return false;
      }
      if (cls === "agy") {
        try {
          if (lc.cwd) checkAgyTrustPrecheckSync({ cwd: lc.cwd });
        } catch (err) {
          options.log?.(`drumbeat[local-tmux]: agy precheck refused for ${finding.instance}: ${(err as Error).message}`);
          return false;
        }
      }
      const target = tmuxTarget(lc.tmux);
      if (paneHasRecentHumanActivity(runtime, target)) {
        markDeferred(relauncher, true);
        options.log?.(
          `drumbeat[local-tmux]: relance ${finding.instance} → ${target} DEFERRED (human active in pane)`
        );
        return false;
      }
      // literal command + separate Enter(s) — a combined `send-keys cmd Enter`
      // doesn't commit in a TUI (the reported "line written, no Enter") and
      // without -l the command keys can be misread as tmux key names.
      const ok = tmuxSendSubmit(runtime, target, command, {
        profile: cls,
        mode: "shell-relaunch",
      });
      options.log?.(
        `drumbeat[local-tmux]: relance ${finding.instance} → tmux send-keys -t ${target} (${ok ? "ok" : "failed"})`
      );
      return ok;
    }
  };
  return relauncher;
}

/** Fallback: detached background respawn of the captured command + notify. */
export function headlessRelauncher(options: RelauncherCommonOptions = {}): H2ARelauncher {
  const runtime = options.runtime ?? defaultRelauncherRuntime;
  return {
    relance(finding: H2ADrumbeatFinding): boolean {
      const lc = finding.launchContext;
      const command = lc?.resumeCommand ?? lc?.command;
      if (!command) return false; // nothing to respawn
      const cls = classifyCliCommand(command);
      if (cls === "unknown") {
        options.log?.(`drumbeat[headless]: refusing unclassified relaunch command for ${finding.instance}`);
        return false;
      }
      let spawnTarget: string | { file: string; args: readonly string[]; cwd?: string } = command;
      if (cls === "agy") {
        const cwd = lc?.cwd;
        if (!cwd) {
          options.log?.(`drumbeat[headless]: refusing agy relaunch without cwd for ${finding.instance}`);
          return false;
        }
        try {
          checkAgyTrustPrecheckSync({ cwd });
        } catch (err) {
          options.log?.(`drumbeat[headless]: agy precheck refused for ${finding.instance}: ${(err as Error).message}`);
          return false;
        }
        // PORT-EDGE: inject (P8b)
        const bin = tryGetH2aEntrypointPath();
        if (!bin || !existsSync(bin)) {
          options.log?.(`drumbeat[headless]: missing h2a bin for agy relaunch (${bin ?? "unregistered"})`);
          return false;
        }
        spawnTarget = {
          file: process.execPath,
          args: [bin, "run", "agy", cwd, "--no-attach", "--background", "--no-h2a"],
          cwd,
        };
      }
      const ok = runtime.spawnDetached(spawnTarget, { cwd: lc?.cwd });
      const note = `drumbeat[headless]: relance ${finding.instance} → detached "${command}" (${ok ? "spawned" : "failed"})`;
      options.log?.(note);
      runtime.notify?.(note);
      return ok;
    }
  };
}

/** Try each adapter in order; the first to issue a relance wins (D3 fallback). */
export function chainRelauncher(...relaunchers: readonly H2ARelauncher[]): H2ARelauncher {
  return {
    async relance(finding: H2ADrumbeatFinding): Promise<boolean> {
      for (const r of relaunchers) {
        if (await r.relance(finding)) return true;
        if (deferredRelaunchers.has(r)) return false;
      }
      return false;
    }
  };
}

function envelopeId(now: number): string {
  return `env:${now}:${randomBytes(4).toString("hex")}`;
}

/**
 * D4 remote adapter: sign a `drumbeat.resume` envelope and deliver it to the
 * target instance's declared remote endpoint. It never executes remote code.
 */
export function remoteRelauncher(options: RemoteRelauncherOptions): H2ARelauncher {
  const store = options.root ? createLocalStore({ root: options.root }) : undefined;
  const resolveEndpoint =
    options.resolveEndpoint ??
    ((instance: string): string | undefined =>
      store?.findInstance(instance)?.endpoints.find((e) => e.kind === "remote")?.uri);
  const sendImpl = options.sendImpl ?? sendRemoteEnvelope;

  return {
    async relance(finding: H2ADrumbeatFinding): Promise<boolean> {
      const endpoint = await resolveEndpoint(finding.instance);
      if (!endpoint) {
        options.log?.(`drumbeat[remote]: no remote endpoint for ${finding.instance}`);
        return false;
      }

      const now = options.now?.() ?? Date.now();
      const envelope = createEnvelope<H2ADrumbeatResumeBody>({
        id: envelopeId(now),
        type: "event",
        actor: options.actor,
        target: { instance: finding.instance },
        body: {
          kind: H2A_DRUMBEAT_RESUME_BODY_KIND,
          target: finding.instance,
          reason: finding.reason,
          requestedBy: options.actor.instance
        },
        createdAt: new Date(now).toISOString()
      });

      try {
        const result = await sendImpl(endpoint, envelope, {
          by: options.actor.instance,
          privateKeyPem: options.privateKeyPem
        });
        const ok = result.status >= 200 && result.status < 300;
        options.log?.(
          `drumbeat[remote]: relay ${finding.instance} -> ${endpoint} (${result.status}${ok ? " ok" : " failed"})`
        );
        return ok;
      } catch (error) {
        options.log?.(
          `drumbeat[remote]: relay ${finding.instance} -> ${endpoint} failed (${(error as Error).message})`
        );
        return false;
      }
    }
  };
}

export type H2ARelauncherKind = "logging" | "local-tmux" | "headless" | "remote" | "auto";
