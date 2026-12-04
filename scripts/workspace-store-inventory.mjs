import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
const started = new Date();
const seen = new Set();
const viewBytesPerLane = 5 * 1024 ** 2;
const cli = (file, args) => execFileSync(file, args, { encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 ** 2 });
const hostTemporary = path => /^\/(?:var\/)?tmp(?:\/|$)/.test(path);
function measure(path, device, bytes, dependencies, unknowns, category) {
  try {
    const file = lstatSync(path, { bigint: true });
    if (file.dev !== device) {
      unknowns.crossDevice++;
      return;
    }
    const key = `${file.dev}:${file.ino}`;
    const allocated = Number(file.blocks) * 512;
    if (category === 'dependencies' && !dependencies.links.has(key)) {
      if (file.nlink > 1 && !file.isDirectory()) dependencies.links.add(key);
      dependencies.bytes += allocated;
    }
    if (file.isDirectory() || file.nlink === 1n || !seen.has(key)) bytes[category] += allocated;
    if (!file.isDirectory() && file.nlink > 1n) seen.add(key);
    if (!file.isDirectory()) return;
    for (const name of readdirSync(path)) {
      let child = category;
      if (category === 'checkout') {
        if (name === 'node_modules') child = 'dependencies';
        else if (/^(dist|build|coverage|test-results|playwright-report|\.svelte-kit|\.vite)$/.test(name)) child = 'build';
        else if (/^(tmp|\.tmp|\.cache|\.h2a)$/.test(name)) child = 'scratch';
      }
      measure(join(path, name), device, bytes, dependencies, unknowns, child);
    }
  } catch (error) {
    if (error.code === 'ENOENT') unknowns.vanished++;
    else if (error.code === 'EACCES' || error.code === 'EPERM') unknowns.unreadable++;
    else throw error;
  }
}

function digest(path) {
  return lstatSync(path).isFile() ? createHash('sha256').update(readFileSync(path)).digest('hex') : null;
}

function inspectLane(repo, path) {
  const bytes = { checkout: 0, dependencies: 0, build: 0, scratch: 0 };
  const dependencies = { bytes: 0, links: new Set() };
  const unknowns = { unreadable: 0, vanished: 0, crossDevice: 0, identity: false };
  let hashes = [];
  try {
    const dir = lstatSync(path, { bigint: true });
    if (!dir.isDirectory() || realpathSync(path) !== path) return { path, protection: 'unknown', bytes, unknowns: { path: 'alias' } };
    measure(path, dir.dev, bytes, dependencies, unknowns, 'checkout');
    hashes = ['package-lock.json', 'package.json'].map(name => digest(join(path, name)));
  } catch (error) {
    if (!['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) throw error;
    unknowns.identity = true;
  }
  const candidateKey = hashes.length && hashes.every(Boolean) ? JSON.stringify([repo, ...hashes]) : null;
  return { path, candidateKey, protection: 'unknown', bytes, completeDependencyBytes: dependencies.bytes, unknowns };
}

function inspectEngines() {
  const sockets = new Set();
  try {
    const contexts = cli('docker', ['context', 'ls', '--format', '{{.Name}}\t{{.DockerEndpoint}}']).trim();
    return contexts.split('\n').filter(Boolean).map(line => {
      const [name, endpoint] = line.split('\t');
      if (!endpoint?.startsWith('unix:///') || hostTemporary(endpoint.slice(7))) return { name, status: 'unmeasured_endpoint' };
      try {
        const socket = realpathSync(endpoint.slice(7));
        if (hostTemporary(socket)) return { name, status: 'unmeasured_endpoint' };
        if (sockets.has(socket)) return { name, status: 'same_socket' };
        sockets.add(socket);
        const totals = cli('docker', ['--host', `unix://${socket}`, 'system', 'df', '--format', '{{json .}}']);
        return { name, status: 'measured', totals: totals.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) };
      } catch (error) {
        return { name, status: 'unavailable', code: error.code ?? error.status ?? 'unsupported_response' };
      }
    });
  } catch (error) {
    return [{ status: 'discovery_unavailable', code: error.code ?? error.status }];
  }
}

const lanes = [];
for (const root of process.argv.slice(2)) {
  if (hostTemporary(resolve(root))) throw new Error('Repository must be outside host temporary storage');
  const repo = realpathSync(root);
  if (hostTemporary(repo)) throw new Error('Repository must be outside host temporary storage');
  const records = cli('git', ['-C', repo, 'worktree', 'list', '--porcelain', '-z']).split('\0');
  const paths = records.filter(record => record.startsWith('worktree ')).map(record => record.slice(9));
  for (const path of paths.filter(path => path.startsWith(`${repo}/tmp/`) || path.startsWith(`${repo}/.tmp/`)).sort()) {
    lanes.push(inspectLane(repo, path));
  }
}
const groups = new Map();
for (const lane of lanes) {
  if (!lane.candidateKey || !lane.completeDependencyBytes || Object.values(lane.unknowns).some(Boolean)) continue;
  const group = groups.get(lane.candidateKey) ?? { candidateKey: lane.candidateKey, paths: [], privateBytes: 0, grossStoreBytes: 0 };
  group.paths.push(lane.path);
  group.privateBytes += lane.completeDependencyBytes;
  group.grossStoreBytes = Math.max(group.grossStoreBytes, lane.completeDependencyBytes);
  groups.set(lane.candidateKey, group);
}
const cohorts = Array.from(groups.values(), group => {
  const viewBudgetBytes = group.paths.length * viewBytesPerLane;
  return { ...group, viewBudgetBytes, projectedNetBytes: group.privateBytes - group.grossStoreBytes - viewBudgetBytes };
});
const engines = inspectEngines();
console.log(JSON.stringify({ started, elapsedMs: Date.now() - started.getTime(), lanes, cohorts, engines,
  unknowns: ['workspace manifests and local inputs', 'install toolchain and resolver/rebuild policy', 'lease/PR/resume authority', 'staging, cache and volume deltas'],
}, null, 2));
