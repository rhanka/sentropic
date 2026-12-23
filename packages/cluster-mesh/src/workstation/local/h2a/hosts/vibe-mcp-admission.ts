/**
 * Mistral Vibe's MCP tool admission rule, ported to TypeScript (read from the
 * installed mistral-vibe 3.1.5 sources, never executed):
 *
 * - `mistralai_vibe_local_harness/vibe/_mcp_naming.py` `build_route_snapshot`
 *   marks a remote tool `enabled` only when it is not user-disabled, its
 *   input schema's top-level type is `object` (`_tool_schemas.py`
 *   `type_is_not_object`) and its `_meta.ui.visibility` includes `"model"`
 *   (`_mcp_apps.py` `mcp_tool_visibility`). Only enabled tools land in the
 *   snapshot's `groups`.
 * - `vibe/app_server/_unified_harness_backend_adapter.py` `_session_mcp_state`
 *   then indexes `judged[(server, remote_name)]` for EVERY descriptor the
 *   server listed, while `judged` is built from `groups` only. A listed tool
 *   that is not enabled raises `KeyError: (server, remote_name)`, which fails
 *   `session/start` (`[internal_error] ('h2a', 'submit_intent')`).
 *
 * So for Vibe a listed tool that is app-only (`visibility: ["app"]`) or whose
 * input schema is not an object does not "drop silently": it crashes the
 * session. Names are a separate, non-fatal concern: Vibe derives a display
 * name `<server>_<remote>` and a programmatic name `<remote>`, renaming (with a
 * sha256 suffix) any name that is not an identifier or that collides.
 */

import { createHash } from "node:crypto";

/** The naming contract version Vibe stamps on its route revisions. */
export const VIBE_MCP_NAMING_VERSION = "mistral.vibe.mcp-naming/v1";

/** Why Vibe would leave a listed tool out of its routed groups. */
export type VibeToolRefusal = "model_invisible" | "schema_not_object";

/** The minimal descriptor shape the rule reads. */
export interface VibeAdmissionTool {
  readonly name: string;
  readonly inputSchema?: unknown;
  readonly _meta?: unknown;
}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const IDENTIFIER_CHARACTER = /[A-Za-z0-9_$]/;
const MAX_REF_DEPTH = 32;
const ARRAY_INDEX = /^(?:0|[1-9][0-9]*)$/;
const MISSING = Symbol("missing");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `_mcp_apps.py` `mcp_tool_visibility`: who may call a tool. */
export function vibeToolVisibility(meta: unknown): ReadonlySet<"model" | "app"> {
  const both = new Set<"model" | "app">(["model", "app"]);
  const ui = isRecord(meta) ? meta["ui"] : undefined;
  const declared = isRecord(ui) ? ui["visibility"] : undefined;
  if (!Array.isArray(declared) || !declared.every((item) => item === "model" || item === "app")) {
    return both;
  }
  return new Set(declared as ("model" | "app")[]);
}

function resolvePointer(root: unknown, pointer: string): unknown {
  if (pointer === "") return root;
  if (!pointer.startsWith("/")) return MISSING;
  let node: unknown = root;
  for (const raw of pointer.slice(1).split("/")) {
    const token = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (isRecord(node) && Object.prototype.hasOwnProperty.call(node, token)) {
      node = node[token];
    } else if (Array.isArray(node) && ARRAY_INDEX.test(token) && Number(token) < node.length) {
      node = node[Number(token)];
    } else {
      return MISSING;
    }
  }
  return node;
}

/** `_tool_schemas.py` `_TopLevelTypes`: the sorted top-level types, or undefined. */
function topLevelTypes(root: unknown): string[] | undefined {
  const reading: string[] = [""];
  const read = new Map<string, string[] | undefined>();
  const ofRef = (reference: unknown): string[] | undefined => {
    if (typeof reference !== "string" || !reference.startsWith("#")) return undefined;
    const pointer = reference.slice(1);
    if (reading.includes(pointer) || reading.length > MAX_REF_DEPTH) return undefined;
    if (read.has(pointer)) return read.get(pointer);
    const target = resolvePointer(root, pointer);
    reading.push(pointer);
    let types: string[] | undefined;
    try {
      types = target === MISSING ? undefined : of(target);
    } finally {
      reading.pop();
    }
    read.set(pointer, types);
    return types;
  };
  const of = (schema: unknown): string[] | undefined => {
    if (!isRecord(schema)) return undefined;
    if ("$ref" in schema) return ofRef(schema["$ref"]);
    const typeNames = schema["type"];
    let types: Set<string> | undefined;
    if (typeof typeNames === "string") types = new Set([typeNames]);
    else if (Array.isArray(typeNames) && typeNames.length > 0) {
      types = new Set(typeNames.map((name) => (typeof name === "string" ? name : "")));
    }
    for (const keyword of ["anyOf", "oneOf"]) {
      const branches = schema[keyword];
      if (!Array.isArray(branches) || branches.length === 0) continue;
      const union = new Set<string>();
      let complete = true;
      for (const branch of branches) {
        const found = of(branch);
        if (found === undefined) {
          complete = false;
          break;
        }
        for (const type of found) union.add(type);
      }
      if (complete) types = types === undefined ? union : new Set([...types].filter((type) => union.has(type)));
    }
    return types === undefined ? undefined : [...types].sort();
  };
  return of(root);
}

/** `_tool_schemas.py` `type_is_not_object`. */
export function vibeTypeIsNotObject(schema: unknown): boolean {
  const types = topLevelTypes(schema);
  return types !== undefined && !(types.length === 1 && types[0] === "object");
}

/**
 * Why Vibe would leave this tool out of its routed groups (and, as a listed
 * descriptor, crash `session/start`), or undefined when Vibe admits it.
 */
export function vibeToolRefusal(tool: VibeAdmissionTool): VibeToolRefusal | undefined {
  if (vibeTypeIsNotObject(tool.inputSchema)) return "schema_not_object";
  if (!vibeToolVisibility(tool._meta).has("model")) return "model_invisible";
  return undefined;
}

/** `_mcp_naming.py` `_is_identifier`. */
export function vibeIsIdentifier(value: string): boolean {
  return IDENTIFIER.test(value);
}

/** `_mcp_naming.py` `_normalize_identifier`. */
export function vibeNormalizeIdentifier(value: string): string {
  let normalized = [...value].map((character) => (IDENTIFIER_CHARACTER.test(character) ? character : "_")).join("") || "_";
  if (/^[0-9]/.test(normalized)) normalized = `_${normalized}`;
  return normalized;
}

function uniqueDigestName(candidate: string, digest: string, used: ReadonlySet<string>): string {
  for (let length = 8; length <= digest.length; length++) {
    const name = `${candidate}_${digest.slice(0, length)}`;
    if (!used.has(name)) return name;
  }
  throw new Error("Unable to resolve deterministic MCP name collision");
}

const sha256 = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");

/**
 * `_mcp_naming.py` `_display_names` for ONE server: the name Vibe config,
 * permission rules and the UI give each remote tool. A tool keeps
 * `<server>_<remote>` only when that is an identifier owned by one tool.
 */
export function vibeDisplayNames(serverName: string, remoteNames: readonly string[]): Map<string, string> {
  const candidates = new Map(remoteNames.map((remote) => [remote, vibeNormalizeIdentifier(`${serverName}_${remote}`)]));
  const owners = new Map<string, number>();
  for (const candidate of candidates.values()) owners.set(candidate, (owners.get(candidate) ?? 0) + 1);
  const result = new Map<string, string>();
  const used = new Set<string>();
  for (const remote of [...remoteNames].sort()) {
    const candidate = candidates.get(remote)!;
    const raw = `${serverName}_${remote}`;
    const unique = owners.get(candidate) === 1;
    let name: string;
    if (vibeIsIdentifier(raw) && unique) name = raw;
    else if (unique && !used.has(candidate)) name = candidate;
    else name = uniqueDigestName(candidate, sha256(Buffer.concat([Buffer.from(serverName), Buffer.from([0]), Buffer.from(remote)])), used);
    result.set(remote, name);
    used.add(name);
  }
  return result;
}

/** `_mcp_naming.py` `_tool_names`: the programmatic name of each remote tool. */
export function vibeProgrammaticNames(remoteNames: readonly string[]): Map<string, string> {
  const raw = [...new Set(remoteNames)].sort();
  const candidates = new Map(raw.map((name) => [name, vibeNormalizeIdentifier(name)]));
  const owners = new Map<string, number>();
  for (const candidate of candidates.values()) owners.set(candidate, (owners.get(candidate) ?? 0) + 1);
  const result = new Map<string, string>();
  const used = new Set<string>();
  for (const name of raw) {
    const candidate = candidates.get(name)!;
    let resolved: string;
    if (vibeIsIdentifier(name) && name === candidate) resolved = name;
    else if (owners.get(candidate) === 1 && !used.has(candidate)) resolved = candidate;
    else resolved = uniqueDigestName(candidate, sha256(name), used);
    result.set(name, resolved);
    used.add(resolved);
  }
  return result;
}
