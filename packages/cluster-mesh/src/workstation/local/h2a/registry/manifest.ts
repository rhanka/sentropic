/**
 * `./registry/manifest` JSON export: the package-owned
 * `registry/entries.v1.json` wrapper (contract §3.1). Metadata only: reading
 * it starts nothing and imports no provider code.
 */
import { readFileSync } from "node:fs";

// PORT-EDGE: inject (P8b): the entries file stays in the host package.
// Loading is lazy so importing this module before `registerHostPaths`
// cannot throw; the first read resolves (and caches) the registered path.
// When the host wires before importing (the normal P9 order), the eager
// load below preserves the upstream fail-at-import behaviour. F6 (P13):
// registration also (re)loads immediately, so `registryPackageManifestText`
// is current at any read after registration — a primitive string export
// cannot trap its own read, so loading on registration is its load-on-read.
import { getRegistryEntriesPath, onHostPathsRegistered, tryGetHostPaths } from "../inject-ports.js";

export interface RegistryPackageManifest {
  format: "sentropic.registry-package/v1";
  entries: unknown[];
}

/**
 * Caveat (P13-6, P14): a read before `registerHostPaths` yields `""`
 * silently — a primitive string export cannot trap its own read.
 * Consumers that require a loud failure must read
 * `registryPackageManifest` properties instead, which throw
 * `InjectionNotRegisteredError` until host paths are registered.
 * Any read after registration is current (F6).
 */
export let registryPackageManifestText = "";

let cached: { path: string; manifest: RegistryPackageManifest } | undefined;

function loadManifest(): RegistryPackageManifest {
  const path = getRegistryEntriesPath();
  if (!cached || cached.path !== path) {
    const text = readFileSync(path, "utf8");
    registryPackageManifestText = text;
    cached = { path, manifest: JSON.parse(text) as RegistryPackageManifest };
  }
  return cached.manifest;
}

if (tryGetHostPaths() !== undefined) loadManifest();
onHostPathsRegistered(() => {
  loadManifest();
});

export const registryPackageManifest: RegistryPackageManifest = new Proxy(
  {} as RegistryPackageManifest,
  {
    get(_target, prop, receiver) {
      return Reflect.get(loadManifest(), prop, receiver);
    },
    has(_target, prop) {
      return Reflect.has(loadManifest(), prop);
    },
    ownKeys() {
      return Reflect.ownKeys(loadManifest());
    },
    getOwnPropertyDescriptor(_target, prop) {
      return Reflect.getOwnPropertyDescriptor(loadManifest(), prop);
    },
  },
);
