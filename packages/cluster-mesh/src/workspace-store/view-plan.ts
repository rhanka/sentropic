import { dirname } from 'node:path/posix';
import type { WorkspaceStoreReceiptV1, WorkspaceStoreScriptV1 } from './receipt.js';

interface NpmLockPackage {
  readonly name?: string;
  readonly version?: string;
  readonly resolved?: string;
  readonly link?: boolean;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly optionalDependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
}

const modules = 'node_modules/';
const nested = '/' + modules;
export const packageGroup = (path: string): string => path.split('/').slice(0, path.startsWith('@') ? 2 : 1).join('/');

/** Resolve npm's lockfile locations before choosing which physical package trees must move together. */
export function planWorkspaceStoreViewV1(packages: Readonly<Record<string, NpmLockPackage>>):
  Required<Pick<WorkspaceStoreReceiptV1, 'workspaceLinks' | 'workspaceLocal' | 'workspaceClosure'>> {
  const entries = Object.entries(packages).sort(([a], [b]) => a.localeCompare(b, 'en'));
  const roots = entries.filter(([path]) => path.startsWith(modules));
  const workspaceLinks = Object.fromEntries(roots.flatMap(([path, pkg]) =>
    pkg.link && pkg.resolved && !path.includes(nested) ? [[path.slice(modules.length), pkg.resolved]] : []));
  const workspaceLocal = entries.flatMap(([path, pkg]) =>
    (!path.startsWith(modules) && path.includes(nested)) || (pkg.link && path.includes(nested)) ? [path] : []);
  const resolveDependency = (path: string, name: string) => {
    for (let parent = path; parent !== '.'; parent = dirname(parent)) {
      const candidate = parent + nested + name;
      if (Object.hasOwn(packages, candidate)) return candidate;
    }
    return modules + name;
  };

  // A package's nested installs move with it. Propagate back through any consumer of that group.
  const reverse = new Map<string, Set<string>>();
  for (const [path, pkg] of roots) {
    if (pkg.link) continue;
    const group = packageGroup(path.slice(modules.length));
    for (const name of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies })) {
      const target = resolveDependency(path, name);
      const provider = packageGroup(target.slice(modules.length));
      const consumers = reverse.get(provider) ?? new Set<string>();
      if (group !== provider) consumers.add(group);
      reverse.set(provider, consumers);
    }
  }
  const local = new Set(Object.keys(workspaceLinks));
  for (const [path, pkg] of roots) if (pkg.resolved?.startsWith('file:')) local.add(packageGroup(path.slice(modules.length)));
  for (const group of local) for (const consumer of reverse.get(group) ?? []) local.add(consumer);
  const workspaceClosure = roots.flatMap(([path, pkg]) => {
    const relative = path.slice(modules.length);
    if (pkg.link || !pkg.version || !local.has(packageGroup(relative))) return [];
    return [{ name: pkg.name ?? relative.split(nested).at(-1)!, path: relative, version: pkg.version }];
  });
  return { workspaceLinks, workspaceLocal, workspaceClosure };
}

/** Apply the caller's reviewed rebuild policy to exact installed package paths. */
export function verifyWorkspaceStoreRebuildsV1(scripts: readonly WorkspaceStoreScriptV1[], required: readonly string[]): void {
  const byPath = new Map(scripts.map(script => [script.path, script]));
  for (const path of required) {
    const script = byPath.get(path);
    if (script?.disposition === 'rebuilt') continue;
    const detail = script && ('reason' in script ? script.reason : script.disposition);
    throw new Error(`Required rebuild for ${script?.name ?? path} at ${path}: ${detail ?? 'missing receipt'}`);
  }
}
