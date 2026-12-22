/** Lightweight consumer. No business runtime. */
import type { Readable, Writable } from "node:stream";
import type { CentralMcpPathsOptions } from "./mcp-central-discovery.js";
import type { CentralMcpAttachment } from "./mcp-central-context.js";
import type { CentralSweepClock } from "./mcp-central.js";
export type BridgeStartup = () => Promise<void>;
export interface CentralMcpStdioBridgeOptions extends CentralMcpPathsOptions {
  endpoint?: string; stdin: Readable; stdout: Writable; signal?: AbortSignal;
  workspaceRoot?: string; attachment?: CentralMcpAttachment; ensure?: () => Promise<void>;
  clock?: CentralSweepClock;
  startup?: BridgeStartup;
  attachOnly?: boolean;
  registryTools?: ReadonlyArray<unknown>;
  pluginVersion?: string;
  warnedVersionPair?: string;
  stderr?: { write: (chunk: string) => unknown };
  /** Test seam: wraps the upstream catalogue fetch (fault injection). */
  fetchCatalogue?: (owner: { generation: string }, fetch: () => Promise<unknown>) => Promise<unknown>;
}
import { bridgeCentralMcpStdio as runBridge } from "./handover/shim-bridge.js";
export function bridgeCentralMcpStdio(options: CentralMcpStdioBridgeOptions): Promise<void> { return runBridge(options); }
