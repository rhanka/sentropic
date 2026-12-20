/**
 * FOUNDATION Point 3 target contracts (`@sentropic/cluster-mesh/workstation/process-pilot`):
 * cluster-mesh directly supervises CLI child processes, wraps PTYs, owns
 * run-proof birth tuples from spawn t=0, and hosts/routes the h2a MCP server
 * lifecycle. `NativeTerminalAttachmentPort` in M1 is a strict subset adapter
 * of `PtyBackendDriverPort`.
 */
export interface RawPtyHandle {
  readonly pid: number;
  write(bytes: Uint8Array): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  onData(cb: (chunk: Uint8Array) => void): () => void;
  onExit(cb: (code: number | null, signal: string | null) => void): () => void;
}

export interface PtyBackendDriverPort {
  /** Low-level OS PTY open/resize/close syscall shim (only native addon/OS fd piece in h2a). */
  openPty(
    cols: number,
    rows: number,
    env: Readonly<Record<string, string>>,
    cwd: string,
    argv: readonly string[],
  ): Promise<RawPtyHandle>;
}

export interface HarnessLaunchRequest {
  readonly launchId: string;
  readonly cliKind: 'claude' | 'muse' | 'codex' | 'gemini' | 'agy' | (string & {});
  readonly workspaceRoot: string;
  readonly cols: number;
  readonly rows: number;
  readonly args?: readonly string[];
}

export interface ManagedRunContext {
  readonly runId: string;
  readonly launchId: string;
  readonly cliKind: string;
  readonly workspaceRoot: string;
  readonly startedAt: string;
}

export interface ManagedCliRun {
  readonly context: ManagedRunContext;
  readonly pid: number;
  stop(reason?: string): Promise<void>;
}

export interface McpEndpointDescriptor {
  readonly runId: string;
  readonly transport: 'stdio' | 'unix-socket' | 'loopback-http';
  readonly address: string;
}

export interface H2aHarnessHooksPort {
  /** Pure human-to-agent harness semantics: prompt formatting, skill injection, turn hooks. */
  buildCliLaunchSpec(req: HarnessLaunchRequest): Promise<{
    readonly argv: readonly string[];
    readonly envPatch: Readonly<Record<string, string>>;
  }>;
  handleHarnessMcpToolCall(toolName: string, args: unknown, ctx: ManagedRunContext): Promise<unknown>;
}

export interface ClusterMeshWorkstationPilot {
  /** Spawns and supervises CLI processes with PTY wrapping owned by cluster-mesh. */
  spawnManagedCliSession(req: HarnessLaunchRequest): Promise<ManagedCliRun>;
  /** Starts and routes the h2a MCP server lifecycle for a managed run. */
  startManagedMcpServer(runId: string): Promise<McpEndpointDescriptor>;
  superviseAll(): Promise<void>;
}
