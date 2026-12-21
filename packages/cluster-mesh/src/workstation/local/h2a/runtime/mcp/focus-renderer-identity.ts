import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";

// PORT-EDGE: inject (P8b)
import { getFocusKitDir } from "../../inject-ports.js";

import { fingerprint, npmLayoutOf } from "../handover/unmanaged-install.js";
import { currentCliVersion, isNewerVersion } from "../upgrade/index.js";

export const FOCUS_RENDERER_STALE_CODE = "focus-renderer-stale" as const;
export const FOCUS_RENDERER_STALE_HINT = "reload plugins (/reload-plugins) or relaunch the session" as const;

export type FocusRendererBackend = "svelte" | "vue";

export interface FocusRendererIdentity {
  readonly h2aVersion: string;
  readonly rendererVersion: string;
  readonly validatorVersion: string;
  readonly renderer: FocusRendererBackend;
  readonly rendererDigest: string;
  readonly dsElementsVersion: string | null;
  readonly diagramCanvasVersion: string | null;
}

export interface FocusRendererStaleWarning {
  readonly code: typeof FOCUS_RENDERER_STALE_CODE;
  readonly servedVersion: string;
  readonly installedVersion: string;
  readonly hint: typeof FOCUS_RENDERER_STALE_HINT;
  readonly message: string;
}

export interface FocusVersionStatus {
  readonly servedVersion: string | null;
  readonly installedVersion: string | null;
}

export type FocusVersionStatusProvider = () => FocusVersionStatus;

// PORT-EDGE: inject (P8b): resolved at read time; readers below already
// degrade to empty/unknown when the kit (or its registration) is absent.
const kitFile = (name: string): string => join(getFocusKitDir(), name);
const DIAGRAM_BANNER_READ_BYTES = 32_768;
const SERVED_H2A_VERSION = currentCliVersion();

interface RendererManifestLike {
  readonly rendererVersion?: unknown;
  readonly validatorVersion?: unknown;
  readonly html?: unknown;
  readonly diagramRenderer?: { readonly version?: unknown };
}

function readJsonAsset(name: string): RendererManifestLike {
  try {
    return JSON.parse(readFileSync(kitFile(name), "utf8")) as RendererManifestLike;
  } catch {
    return {};
  }
}

function readDiagramViewsBanner(): string {
  let fd: number | undefined;
  try {
    fd = openSync(kitFile("diagram-views.mjs"), "r");
    const buf = Buffer.allocUnsafe(DIAGRAM_BANNER_READ_BYTES);
    const bytesRead = readSync(fd, buf, 0, DIAGRAM_BANNER_READ_BYTES, 0);
    const text = buf.toString("utf8", 0, bytesRead);
    const end = text.indexOf("*/");
    return end >= 0 ? text.slice(0, end) : text;
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function readRendererHtmlDigest(assetName: string): string {
  try {
    const bytes = readFileSync(kitFile(assetName));
    return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  } catch {
    return "sha256:unknown";
  }
}

function parseBannerVersion(banner: string, pkgName: string): string | null {
  const escaped = pkgName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = banner.match(new RegExp(`^${escaped}@([^\\s]+)$`, "m"));
  return match?.[1] ?? null;
}

export function readFocusRendererIdentity(
  renderer: FocusRendererBackend = "svelte",
  overrides?: { readonly h2aVersion?: string; readonly rendererSha256?: string }
): FocusRendererIdentity {
  const manifestName = renderer === "vue" ? "renderer-vue-manifest.json" : "renderer-manifest.json";
  const htmlAssetName = renderer === "vue" ? "renderer-vue.html" : "renderer.html";
  const manifest = readJsonAsset(manifestName);
  const svelteManifest = renderer === "vue" ? readJsonAsset("renderer-manifest.json") : manifest;
  let banner = "";
  try {
    banner = readDiagramViewsBanner();
  } catch {
    banner = "";
  }

  const rendererVersion =
    typeof manifest.rendererVersion === "string" && manifest.rendererVersion.length > 0
      ? manifest.rendererVersion
      : "unknown";
  const validatorVersion =
    typeof manifest.validatorVersion === "string" && manifest.validatorVersion.length > 0
      ? manifest.validatorVersion
      : "unknown";
  const rendererDigest = overrides?.rendererSha256
    ? `sha256:${overrides.rendererSha256}`
    : readRendererHtmlDigest(htmlAssetName);
  const dsElementsVersion =
    typeof svelteManifest.diagramRenderer?.version === "string" &&
    svelteManifest.diagramRenderer.version.length > 0
      ? svelteManifest.diagramRenderer.version
      : parseBannerVersion(banner, "@sentropic/design-system-elements");
  const diagramCanvasVersion = parseBannerVersion(banner, "@sentropic/diagram-canvas");

  return {
    h2aVersion: overrides?.h2aVersion ?? SERVED_H2A_VERSION,
    rendererVersion,
    validatorVersion,
    renderer,
    rendererDigest,
    dsElementsVersion,
    diagramCanvasVersion
  };
}

/**
 * Reuse central's DriftSensor snapshot when injected, otherwise probe the
 * running process entrypoint through the same `npmLayoutOf` + `fingerprint`
 * helpers in `handover/unmanaged-install.js`.
 */
export function readInstalledVersionStatus(
  getVersionStatus?: FocusVersionStatusProvider,
  entry: string | undefined = process.argv[1],
  fallbackServedVersion: string = SERVED_H2A_VERSION
): FocusVersionStatus {
  if (getVersionStatus) {
    try {
      const status = getVersionStatus();
      return {
        servedVersion: status.servedVersion ?? fallbackServedVersion,
        installedVersion: status.installedVersion ?? null
      };
    } catch {
      return { servedVersion: fallbackServedVersion, installedVersion: null };
    }
  }
  if (!entry) {
    return { servedVersion: fallbackServedVersion, installedVersion: null };
  }
  try {
    const layout = npmLayoutOf(entry);
    if (!layout) return { servedVersion: fallbackServedVersion, installedVersion: null };
    const installed = fingerprint(layout);
    return { servedVersion: fallbackServedVersion, installedVersion: installed.packageVersion };
  } catch {
    return { servedVersion: fallbackServedVersion, installedVersion: null };
  }
}

export function evaluateFocusStaleWarning(
  status: FocusVersionStatus
): FocusRendererStaleWarning | undefined {
  const served = status.servedVersion;
  const installed = status.installedVersion;
  if (!served || !installed || !isNewerVersion(installed, served)) return undefined;
  return {
    code: FOCUS_RENDERER_STALE_CODE,
    servedVersion: served,
    installedVersion: installed,
    hint: FOCUS_RENDERER_STALE_HINT,
    message: `WARNING [${FOCUS_RENDERER_STALE_CODE}]: serving @sentropic/h2a ${served}, but ${installed} is installed on disk; ${FOCUS_RENDERER_STALE_HINT}`
  };
}

export function extractFocusStaleWarning(result: unknown): FocusRendererStaleWarning | undefined {
  if (!result || typeof result !== "object") return undefined;
  const candidate = (result as { staleWarning?: unknown }).staleWarning;
  if (!candidate || typeof candidate !== "object") return undefined;
  const record = candidate as Partial<FocusRendererStaleWarning>;
  if (
    record.code !== FOCUS_RENDERER_STALE_CODE ||
    typeof record.message !== "string" ||
    typeof record.servedVersion !== "string" ||
    typeof record.installedVersion !== "string"
  ) {
    return undefined;
  }
  return record as FocusRendererStaleWarning;
}

export function appendFocusStaleWarningContent<
  T extends { content: Array<{ type: "text"; text: string }>; isError?: boolean }
>(result: unknown, shaped: T): T {
  const warning = extractFocusStaleWarning(result);
  if (!warning) return shaped;
  return {
    ...shaped,
    content: [...shaped.content, { type: "text", text: warning.message }]
  };
}
