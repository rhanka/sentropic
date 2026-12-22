// Canevas ③ — reaches the heavy runtime only through the injected
// `loadH2aRuntime()` seam (P13/F2): this package never loads the peer
// by name, so a strict-isolation install resolves it in host scope.

// PORT-EDGE: inject (P8)
import { loadH2aRuntime } from "../../inject-ports.js";

export interface PaneSnapshot {
  readonly degraded: boolean;
  readonly text: string;
}

/**
 * Read-only tmux pane snapshot for a session's CLI view. Lazily loads the heavy
 * runtime; if it is absent or fails, returns `{degraded:true, text:""}` — never
 * invents output.
 */
export async function capturePaneSnapshot(tmuxName: string, lines = 200): Promise<PaneSnapshot> {
  try {
    const rt = (await loadH2aRuntime()) as {
      capturePaneForH2a?: (name: string, lines?: number) => string;
    };
    if (typeof rt.capturePaneForH2a !== "function") return { degraded: true, text: "" };
    return { degraded: false, text: rt.capturePaneForH2a(tmuxName, lines) };
  } catch {
    return { degraded: true, text: "" };
  }
}
