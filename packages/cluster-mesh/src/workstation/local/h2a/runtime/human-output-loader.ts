/**
 * Lot L6a: lazy loader seam for the runtime locale catalog. The catalog
 * lives in the peer's `human-output` subpath; this package never copies
 * strings and never loads the peer by name (P13/F2): the default path
 * goes through the injected `loadHumanOutput()` seam, which the host
 * registers in its own module scope. The `importFn` parameter stays as
 * the caller-supplied test seam. When the catalog cannot load (absent
 * peer, missing export, unregistered seam), the loader degrades to a
 * NAMED diagnostic so callers emit machine output — never a second
 * hardcoded catalog.
 */

// PORT-EDGE: inject (P13/F2)
import { loadHumanOutput } from "../inject-ports.js";

const HUMAN_OUTPUT_PACKAGE = "@sentropic/h2a-runtime/human-output";

export type HumanOutputImportFn = (specifier: string) => Promise<unknown>;

export interface LoadedHumanOutputCatalog {
  readonly locale: string;
  readonly strings: Readonly<Record<string, string>>;
}

export type LoadHumanOutputResult =
  | { readonly ok: true; readonly catalog: LoadedHumanOutputCatalog }
  | { readonly ok: false; readonly reason: "human-output-unavailable"; readonly detail?: string };

function isCatalog(value: unknown): value is LoadedHumanOutputCatalog {
  if (typeof value !== "object" || value === null) return false;
  const record = value as { locale?: unknown; strings?: unknown };
  return typeof record.locale === "string"
    && typeof record.strings === "object"
    && record.strings !== null;
}

export async function loadHumanOutputCatalog(
  importFn?: HumanOutputImportFn,
  locale?: string,
): Promise<LoadHumanOutputResult> {
  let runtime: unknown;
  try {
    runtime = importFn !== undefined ? await importFn(HUMAN_OUTPUT_PACKAGE) : await loadHumanOutput();
  } catch (error) {
    return {
      ok: false,
      reason: "human-output-unavailable",
      detail: error instanceof Error ? error.message : String(error)
    };
  }
  const getCatalog = (runtime as { getHumanOutputCatalog?: unknown }).getHumanOutputCatalog;
  if (typeof getCatalog !== "function") {
    return { ok: false, reason: "human-output-unavailable", detail: "getHumanOutputCatalog is not a function" };
  }
  let catalog: unknown;
  try {
    catalog = (getCatalog as (locale?: string) => unknown)(locale);
  } catch (error) {
    return {
      ok: false,
      reason: "human-output-unavailable",
      detail: error instanceof Error ? error.message : String(error)
    };
  }
  if (!isCatalog(catalog)) {
    return { ok: false, reason: "human-output-unavailable", detail: "catalog has no locale/strings" };
  }
  return { ok: true, catalog };
}
