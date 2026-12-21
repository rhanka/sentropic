/** Verified, reproducible single-module derivatives of DS cc29be88 (§8.3). */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { UiRenderAssets } from "./assets.js";

// PORT-EDGE: inject (P8b)
import { getUiRenderInlineDir } from "../../../inject-ports.js";

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

export function readInlineModule(assets: UiRenderAssets, component = "render"): string {
  if (!["render", "BarChart", "BpmnCanvas", "DecisionDossier"].includes(component)) {
    throw new Error("integrity_mismatch: unknown inline entry");
  }
  // PORT-EDGE: inject (P8b)
  const inlineDir = getUiRenderInlineDir();
  const manifest = JSON.parse(readFileSync(join(inlineDir, "manifest.json"), "utf8")) as {
    sourceManifestSha256: string;
    files: Record<string, { sha256: string }>;
  };
  if (manifest.sourceManifestSha256 !== sha256(JSON.stringify(assets.manifest))) {
    throw new Error("integrity_mismatch: inline entry source manifest");
  }
  const file = `${component}.js`;
  const text = readFileSync(join(inlineDir, file), "utf8");
  if (sha256(text) !== manifest.files[file]?.sha256) {
    throw new Error(`integrity_mismatch: inline entry ${component}`);
  }
  return text;
}
