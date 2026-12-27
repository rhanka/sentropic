/**
 * Reuse stdio's identity/presence/wake activation behind a per-attachment
 * HTTP transport, with tool dispatch routed through the composed Sentropic
 * registry plan (round 2, lazy on first call so the light-shim static graph
 * stays mesh-free). The route only admits or denies: execution stays in
 * this attachment's server, so identity, workspace, store and participant
 * fencing are unchanged from H1.
 */
import { PassThrough, Writable } from "node:stream";
import type { Notification } from "@modelcontextprotocol/sdk/types.js";
// PORT-EDGE: inject (P8)
import { runMcpServe } from "../inject-ports.js";
import type { createLocalStore } from "./local-files/index.js";
import { createMcpServer, type McpCallContext, type McpServer } from "./mcp/server.js";
import { createUiRenderModule, type UiRenderModule } from "./mcp/ui-render/index.js";
import type { H2aRunExecutor } from "./mcp/agent-launch.js";
import type { BrowserAttachment, BrowserDriver } from "./browser/driver.js";
import type { IdentityWorkerGate, McpIdentityStatus } from "./mcp/identity-state.js";
import type { FocusBuildManager } from "./mcp/focus-jobs.js";
import type { FocusVersionStatusProvider } from "./mcp/focus-renderer-identity.js";
import { CENTRAL_ATTACHMENT_ENV, type CentralMcpAttachment } from "./mcp-central-context.js";
import type { AttachmentParticipant } from "./handover/participants.js";
import type { ComposeDaemonOptions } from "../registry/sentropic-daemon.js";

export type CentralAttachmentHandle = { mcp: McpServer; browser?: BrowserAttachment; ready?: Promise<void>; close(): Promise<void> };

/**
 * Install the Sentropic-registry dispatch route on an attachment server.
 * The registry module (and its mesh packages) loads LAZILY on the first
 * tool call: the light-shim fixture tree ships no nested `node_modules`,
 * so a static import here would break every shim child at startup even
 * though the shim path never dispatches. The raw dispatch is captured
 * synchronously at install time, so the later wrapper can never recurse
 * into itself.
 */
function installRegistryDispatch(mcp: McpServer, options: { root: string; workspaceRoot: string }): void {
  const rawCallTool = mcp.callTool.bind(mcp) as McpServer["callTool"];
  let delegate: McpServer["callTool"] | undefined;
  let pending: Promise<McpServer["callTool"]> | undefined;
  const stub = ((name: string, args: Record<string, unknown> | undefined, context?: McpCallContext) => {
    // H1 internals read `h2a_identity_status` SYNCHRONOUSLY
    // (`handover/participants.js identity()`, freeze/checkpoint path): the
    // raw call is sync for the status tool, while any plan route is async by
    // construction. The status read is side-effect-free, identity-scoped and
    // admitted in every view, so it keeps the exact historical sync bytes;
    // every other tool routes through the composed plan below. The MCP call
    // context (per-connection SEP-1865 ui capability) travels with every
    // routed tool so session-scoped tools keep their connection identity.
    if (name === "h2a_identity_status") return rawCallTool(name, args, context);
    return (async () => {
      pending ??= (async () => {
        const { wrapMcpServerWithDaemonRegistry } = await import("../registry/sentropic-daemon.js");
        return wrapMcpServerWithDaemonRegistry({ callTool: rawCallTool }, options).callTool;
      })();
      delegate ??= await pending;
      return delegate(name, args, context);
    })();
  }) as McpServer["callTool"];
  mcp.callTool = stub;
}

export function openCentralAttachment(
  root: string,
  workspace: string,
  store: ReturnType<typeof createLocalStore>,
  context: CentralMcpAttachment | undefined,
  notify: (notification: Notification) => Promise<void>,
  makeRunExecutor?: (env?: Readonly<NodeJS.ProcessEnv>, callerWorkspace?: string, requesterPath?: string) => H2aRunExecutor,
  participant?: AttachmentParticipant,
  registry?: Pick<ComposeDaemonOptions, "lock" | "memory">,
  attachmentOptions?: {
    env?: Readonly<Record<string, string | undefined>>;
    focusBuildManager?: FocusBuildManager;
    focusVersionStatus?: FocusVersionStatusProvider;
    browserDriver?: BrowserDriver;
    browserLeaseLive?: () => boolean;
    /**
     * The central's ONE identity-worker gate. Every attachment joins it, so the
     * bound is over the central's workers, not over each attachment's single one.
     */
    identityWorkerGate?: IdentityWorkerGate;
  }
): CentralAttachmentHandle {
  if (!context) {
    // Direct HTTP sessions serve the ui:// resource surface from the vendored
    // DS build when it verifies (h2a spec §7.2: a load failure NEVER takes the
    // central server down — it serves without ui:// resources, noted on stderr
    // only). The central environment (theme, locale, watermark gate) comes
    // from the server options, defaulting to the live process environment.
    let uiRender: UiRenderModule | undefined;
    try {
      uiRender = createUiRenderModule(attachmentOptions?.env !== undefined
        ? { env: { ...attachmentOptions.env } }
        : undefined);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`h2a central attachment: ui-render assets unavailable (ui:// resources disabled): ${message}\n`);
    }
    const runExecutor = makeRunExecutor?.(attachmentOptions?.env, workspace);
    const mcp = createMcpServer({
      root,
      workspaceRoot: workspace,
      store,
      ...(participant ? { participant } : {}),
      ...(runExecutor ? { runExecutor } : {}),
      ...(uiRender ? { uiRender } : {}),
      ...(attachmentOptions?.env !== undefined ? { focusEnv: attachmentOptions.env } : {}),
      ...(attachmentOptions?.focusBuildManager ? { focusBuildManager: attachmentOptions.focusBuildManager } : {}),
      ...(attachmentOptions?.focusVersionStatus ? { focusVersionStatus: attachmentOptions.focusVersionStatus } : {})
    });
    participant?.bind(mcp);
    const ready = registry ? configureSelectedRegistry(mcp, root, workspace, registry, { context, participant }) : undefined;
    if (!registry) installRegistryDispatch(mcp, { root, workspaceRoot: workspace });
    return { mcp, ready, async close() {
      mcp.notifications.stop();
      if (participant?.transferred()) mcp.sessions.suspend();
      else await mcp.sessions.closeAllAsync("closed");
    } };
  }
  const input = new PassThrough();
  const controller = new AbortController();
  let mcp: McpServer | undefined;
  const output = new Writable({ write(chunk: Buffer, _encoding, done) {
    try {
      const deliveries: Promise<void>[] = [];
      for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
        const message = JSON.parse(line) as Notification;
        if (message.method) deliveries.push(notify(message));
      }
      void Promise.all(deliveries).then(() => done(), (err) => done(err instanceof Error ? err : new Error(String(err))));
    } catch (error) { done(error as Error); }
  } });
  output.on("error", (error) => {
    try {
      process.stderr.write(`h2a central attachment: notification stream error: ${error instanceof Error ? error.message : String(error)}\n`);
    } catch {
      /* diagnostic only */
    }
  });
  const baseEnv = attachmentOptions?.env ?? process.env;
  const daemonEnvironment = Object.fromEntries(Object.entries(baseEnv).filter(([key]) =>
    !(CENTRAL_ATTACHMENT_ENV as readonly string[]).includes(key) &&
    !key.startsWith("H2A_NATIVE_") && !key.startsWith("H2A_MCP_READY_")
  ));
  const env = { ...daemonEnvironment, ...context.env, H2A_ROOT: root };
  const runExecutor = makeRunExecutor?.(env, workspace, context.launchPath);
  const serving = runMcpServe({ ...context.flags, root, host: context.host }, {
    stdin: input, stdout: output, stderr: process.stderr,
    cwd: () => workspace,
    env,
    sharedStore: store,
    ...(participant ? { participant } : {}),
    centralAttachment: true,
    ...(context.lazy ? { lazyAutoOpen: true } : {}),
    // The agent's own process identity (pid + start-time, conv-guard epoch),
    // captured in the shim: this serve loop runs in the CENTRAL process, so a
    // presence opened here must name the shim pid, never the central's.
    ...(context.shimProcessIdentity !== undefined &&
    Number.isSafeInteger(context.shimProcessIdentity.pid) &&
    (context.shimProcessIdentity.pid as number) > 0
      ? {
          agentPid: context.shimProcessIdentity.pid as number,
          ...(Number.isSafeInteger(context.shimProcessIdentity.startTime)
            ? { agentStartTime: context.shimProcessIdentity.startTime as number }
            : {})
        }
      : {}),
    // Enforce reclaim-only once an identity was actually established on a prior
    // generation. If the previous central died before identity_ready landed,
    // participants.attach() still rebaselines ownership via context.resume while
    // identity resolution is allowed to complete its initial mint/reclaim.
    reclaimOnly: Boolean(context.resume && context.expectedInstance),
    expectedInstance: context.expectedInstance,
    signal: controller.signal,
    ...(attachmentOptions?.identityWorkerGate ? { identityWorkerGate: attachmentOptions.identityWorkerGate } : {}),
    onServer(server) { mcp = server; participant?.bind(server); },
    ...(runExecutor ? { runExecutor } : {}),
    ...(attachmentOptions?.focusBuildManager ? { focusBuildManager: attachmentOptions.focusBuildManager } : {}),
    ...(attachmentOptions?.focusVersionStatus ? { focusVersionStatus: attachmentOptions.focusVersionStatus } : {})
  });
  if (!mcp) { controller.abort(); input.end(); throw new Error("central attachment activation failed"); }
  const attachmentServer = mcp as McpServer;
  const browser = context.shimProcessIdentity && attachmentOptions?.browserDriver?.bind(() => {
    if (!attachmentOptions.browserLeaseLive?.()) return undefined;
    const reply = attachmentServer.callTool("h2a_identity_status", {}) as { content: Array<{ text: string }> };
    const status = JSON.parse(reply.content[0].text) as McpIdentityStatus;
    if (status.state !== "identity_ready" || !status.signingAvailable) return undefined;
    const session = attachmentServer.sessions.list().find(entry => entry.sessionId === status.sessionId && entry.instance === status.instance);
    if (!session) return undefined;
    const scope = context.flags.scope ?? "scope:default";
    const registration = store.findInstance(status.instance);
    if (!registration || (!registration.scopes?.includes(scope) &&
        !store.listOrgMembership().some(grant => grant.instance === status.instance && grant.scope === scope))) return undefined;
    return { agent: status.instance, session: status.sessionId, workspace, scope };
  }, attachmentServer.frameBudget.maxBytes);
  const ready = registry ? configureSelectedRegistry(mcp, root, workspace, registry, { context, participant }) : undefined;
  if (!registry) installRegistryDispatch(mcp, { root, workspaceRoot: workspace });
  return { mcp, browser, ready, async close() {
    await browser?.release();
    controller.abort();
    input.end();
    await serving;
    output.destroy();
  } };
}

async function configureSelectedRegistry(mcp: McpServer, root: string, workspaceRoot: string,
  registry: Pick<ComposeDaemonOptions, "lock" | "memory">, attachment: unknown): Promise<void> {
  const { configureMcpServerRegistry } = await import("../registry/sentropic-daemon.js");
  await configureMcpServerRegistry(mcp, { view: "combined", root, workspaceRoot, ...registry, attachment });
}
