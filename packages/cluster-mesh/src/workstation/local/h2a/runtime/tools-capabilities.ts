/**
 * Process shapes for the tools that can act as conductor (review corrected
 * names table; the Codex shape is corrected by the review, not measured on a
 * live row). Kernel `comm` is truncated to 15 usable
 * characters, so matching is by `comm` prefix or `/proc/<pid>/exe` basename;
 * `cmdline` args never name an agent. Unmeasured tools (`stp`) have no entry
 * and fail closed. Capability flags for switch/loops are deliberately not
 * here: this table describes process shape only and never gates the proof.
 */
export interface ToolProofShape {
  readonly host: string;
  readonly agentExact: readonly string[];
  readonly agentPrefixes: readonly string[];
  readonly helperExact: readonly string[];
  readonly helperPrefixes: readonly string[];
}

const shape = (
  host: string,
  agentExact: readonly string[],
  agentPrefixes: readonly string[],
  helperExact: readonly string[] = [],
  helperPrefixes: readonly string[] = [],
): ToolProofShape => ({ host, agentExact, agentPrefixes, helperExact, helperPrefixes });

export const TOOL_PROOF_SHAPES: Readonly<Record<string, ToolProofShape>> = {
  claude: shape('claude', ['claude'], []),
  // One `codex` process directly above the row: no helper hop is stepped
  // over (review correction). Codex's normal shell runs in a sandbox with
  // its own pid namespace, which no parent-process proof can cross.
  codex: shape('codex', ['codex'], []),
  // `comm` arrives truncated and versioned, e.g. `muse-bin-1.5.5-`.
  muse: shape('muse', ['muse'], ['muse-bin-']),
  agy: shape('agy', ['agy'], []),
  // Root is `vibe-rs`; bare `vibe` never matches (review B3).
  vibe: shape('vibe', ['vibe-rs'], ['vibe-rs'], ['vibe-app-server'], ['vibe-app-server']),
};

export function toolProofShapeFor(host: string | undefined): ToolProofShape | undefined {
  const key = host?.toLowerCase();
  return key !== undefined && Object.hasOwn(TOOL_PROOF_SHAPES, key) ? TOOL_PROOF_SHAPES[key] : undefined;
}

export interface NamedFrame {
  readonly comm: string;
  readonly exe?: string;
}

/** `comm` plus the `exe` basename: the two names a process cannot fake by argv. */
export function frameNames(frame: NamedFrame): string[] {
  const exe = /\/claude\/versions\/[^/]+$/.test(frame.exe ?? '') ? 'claude' : frame.exe?.split('/').filter(Boolean).pop();
  return [frame.comm.trim(), ...(exe !== undefined && exe !== frame.comm.trim() ? [exe] : [])];
}

function matchesAny(frame: NamedFrame, exact: readonly string[], prefixes: readonly string[]): boolean {
  return frameNames(frame).some((name) =>
    exact.includes(name) || prefixes.some((prefix) => prefix.length > 0 && name.startsWith(prefix)));
}

export function matchesAgent(frame: NamedFrame, tool: ToolProofShape): boolean {
  return matchesAny(frame, tool.agentExact, tool.agentPrefixes);
}

export function matchesHelper(frame: NamedFrame, tool: ToolProofShape): boolean {
  return matchesAny(frame, tool.helperExact, tool.helperPrefixes);
}

/** The tool a frame belongs to, if any (child-agent cut, review B4). */
export function agentToolOf(frame: NamedFrame): ToolProofShape | undefined {
  return Object.values(TOOL_PROOF_SHAPES).find((tool) => matchesAgent(frame, tool) || frameNames(frame).includes(tool.host));
}
