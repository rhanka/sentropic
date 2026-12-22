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

// PORT-EDGE: inject (P8b): resolved at read time. T7 (P13): kit paths
// resolve OUTSIDE the readers' degrade-to-unknown catches, so an
// unregistered kit dir refuses by name (InjectionNotRegisteredError)
// while a genuinely absent kit file still degrades. Upstream the path
// computation could not throw, so those catches only ever saw fs errors.
const kitFile = (name: string): string => join(getFocusKitDir(), name);
const DIAGRAM_BANNER_READ_BYTES = 32_768;

// T7 (P13): the served version is read lazily on first use, not frozen
// at import — this module can evaluate before `registerHostPaths`, and
// upstream's import-time capture was only safe because self-location
// could not fail there. An unknown result is not memoized, so a later
// registration still heals it.
let servedH2aVersion: string | undefined;
function servedVersion(): string {
  if (servedH2aVersion === undefined || servedH2aVersion === "0.0.0") {
    servedH2aVersion = currentCliVersion();
  }
  return servedH2aVersion;
}

interface RendererManifestLike {
  readonly rendererVersion?: unknown;
  readonly validatorVersion?: unknown;
  readonly html?: unknown;
  readonly diagramRenderer?: { readonly version?: unknown };
}

function readJsonAsset(name: string): RendererManifestLike {
  const path = kitFile(name);
  try {
    return JSON.parse(readFileSync(path, "utf8")) as RendererManifestLike;
  } catch {
    return {};
  }
}

function readDiagramViewsBanner(): string {
  const path = kitFile("diagram-views.mjs");
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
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
  const path = kitFile(assetName);
  try {
    const bytes = readFileSync(path);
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
  // No catch-all here (T7): fs absence already degrades inside the
  // reader; an unregistered kit dir must refuse by name, not read "".
  const banner = readDiagramViewsBanner();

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
    h2aVersion: overrides?.h2aVersion ?? servedVersion(),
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
  fallbackServedVersion: string = servedVersion()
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
