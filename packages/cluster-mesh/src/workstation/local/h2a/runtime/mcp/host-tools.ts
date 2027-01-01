/**
 * Host-gated `tools/list` projection for `h2a mcp-serve --host <cli>`.
 *
 * The ui:// render set (`list_components`, `get_schema`, `render`,
 * `render_<component>`, `submit_intent`) is an MCP Apps (SEP-1865) surface:
 * it is only useful to a host that renders `ui://` resources, and it keeps
 * its bare names because the rendered resource itself calls `submit_intent`
 * by that name (`ui-render/resources.ts` bridge) and the cluster-mesh
 * registry manifest pins them (`registry/manifest.ui-render.json`). Those
 * names and the browser driver's Playwright-compatible names are the
 * documented exceptions to the `h2a_` / `track_` tool prefixes.
 *
 * A host listed in `UI_RENDER_UNSUPPORTED_HOSTS` does not get that set: the
 * Mistral Vibe CLI does not run MCP Apps ("Not supported in this app for
 * now: the interactive UI (MCP Apps)") and, worse, vibe 3.1.5 fails
 * `session/start` with `KeyError: ('h2a', 'submit_intent')` on any listed
 * tool it does not route (the app-only `submit_intent`). For Vibe the
 * projection additionally drops any tool Vibe's admission rule refuses, so a
 * future app-only or non-object tool can never take Vibe down again.
 */

import { vibeToolRefusal, type VibeAdmissionTool } from "../../hosts/vibe-mcp-admission.js";
import { accountsTool } from "../../../../seat-usage/mcp-tool.js";
import { isBrowserTool } from "../browser/tools.js";
import { UI_RENDER_TOOL_NAMES } from "./ui-render/tools.js";

/** Hosts whose MCP client does not support the ui:// render (MCP Apps) set. */
export const UI_RENDER_UNSUPPORTED_HOSTS: readonly string[] = Object.freeze(["vibe"]);

/** Tool-name prefixes every h2a MCP tool carries, outside the documented exceptions. */
export const H2A_TOOL_NAME_PREFIXES: readonly string[] = Object.freeze(["h2a_", "track_"]);

/**
 * The documented exception to `H2A_TOOL_NAME_PREFIXES`: the ui:// render set,
 * whose bare names are part of the MCP Apps contract (h2a spec §4.1) — the
 * per-component `render_<component>` tools included.
 */
export function isUiRenderToolName(name: string): boolean {
  return (UI_RENDER_TOOL_NAMES as readonly string[]).includes(name) || /^render_[A-Za-z][A-Za-z0-9]*$/.test(name);
}

/** True for the documented UI-render, browser and account usage names. */
export function isDocumentedUnprefixedToolName(name: string): boolean {
  return isUiRenderToolName(name) || isBrowserTool(name) || name === accountsTool.name;
}

/** The `tools/list` a host gets from this server. Unknown/absent host: unchanged. */
export function toolsForHost<T extends VibeAdmissionTool>(tools: readonly T[], host: string | undefined): T[] {
  const dropUiRender = host !== undefined && UI_RENDER_UNSUPPORTED_HOSTS.includes(host);
  return tools.filter((tool) => {
    if (dropUiRender && isUiRenderToolName(tool.name)) return false;
    if (host === "vibe" && vibeToolRefusal(tool) !== undefined) return false;
    return true;
  });
}
