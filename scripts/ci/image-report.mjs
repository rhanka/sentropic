import { execFileSync, spawn } from 'node:child_process';
import { createGzip } from 'node:zlib';
import { pathToFileURL } from 'node:url';

// L1 measurement entry point (STUDY.md section 5). Prints, per built image tag,
// the unpacked size (Docker's own image size, the `docker images` column) and —
// when available — the compressed size: the registry manifest layer sum when the
// tag resolves there, otherwise the gzip size of `docker save`. Ceilings are an
// owner decision: no default, and a ceiling fails the report.
const MB = 1e6;
const REF = /^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/;

export const formatBytes = (bytes) => {
  if (!Number.isFinite(bytes) || bytes < 0) throw Error(`Invalid byte count: ${bytes}`);
  if (bytes < MB) return `${(bytes / 1000).toFixed(1)} kB`;
  return bytes < 1000 * MB ? `${(bytes / MB).toFixed(1)} MB` : `${(bytes / (1000 * MB)).toFixed(2)} GB`;
};

export const parsePairs = (values, label) => values.map((value) => {
  const [name, ...rest] = value.split('=');
  const target = rest.join('=');
  if (!name || !target) throw Error(`Expected ${label}=value, got ${value}`);
  return { name, target };
});

// A registry manifest is either a single manifest (layers carry sizes) or an
// index over platforms (no sizes; the caller falls back to the archive).
export const layerBytes = (manifest) => Array.isArray(manifest?.layers) && manifest.layers.length > 0
  ? manifest.layers.reduce((sum, layer) => sum + (layer.size ?? 0), 0)
  : null;

export const evaluate = (rows, { budgets = new Map(), maxMb = null, metric = 'unpacked' } = {}) => {
  const ceilingOf = (role) => budgets.get(role) ?? maxMb;
  // A ceiling that cannot be checked is a failure, not a pass: a built tag with
  // no selected metric must never slip through above its budget.
  const unmeasured = rows.filter((row) => row.status === 'built' && ceilingOf(row.role) != null
    && !Number.isFinite(row[metric]));
  if (unmeasured.length > 0) {
    throw Error(`${unmeasured.map((row) => `${row.role} ${row.ref}`).join(', ')} has no ${metric} size under a declared ceiling`);
  }
  return rows
    .filter((row) => row.status === 'built' && Number.isFinite(row[metric]))
    .map((row) => ({ role: row.role, ref: row.ref, mb: row[metric] / MB, ceiling: ceilingOf(row.role), metric }))
    .filter((entry) => entry.ceiling != null && entry.mb > entry.ceiling);
};

const registryBytes = (ref) => {
  try {
    const inspect = (target) => layerBytes(JSON.parse(execFileSync('docker',
      ['manifest', 'inspect', target], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20000 })));
    const single = inspect(ref);
    if (single !== null) return single;
    const index = JSON.parse(execFileSync('docker', ['manifest', 'inspect', ref],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20000 }));
    const digest = index.manifests?.find((entry) => entry.platform?.architecture === 'amd64')?.digest;
    return digest ? inspect(`${ref}@${digest}`) : null;
  } catch {
    return null;
  }
};

// `docker save` is streamed into gzip instead of being piped through `sh -c`: a
// pipeline reports the status of its last command, so a failed save used to be
// counted as the 20-byte gzip of an empty stream and passed every ceiling.
const archiveBytes = (ref) => {
  if (!REF.test(ref)) throw Error(`Refusing unsafe image ref: ${ref}`);
  return new Promise((resolve, reject) => {
    const child = spawn('docker', ['save', ref], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 900000 });
    const gzip = createGzip({ level: 1 });
    let raw = 0;
    let bytes = 0;
    let stderr = '';
    let status = 0;
    let closed = false;
    let ended = false;
    const settle = () => {
      if (!closed || !ended) return;
      if (status !== 0) reject(Error(`docker save ${ref} exited ${status}: ${stderr.trim() || 'no stderr'}`));
      else if (raw === 0) reject(Error(`docker save ${ref} produced no bytes`));
      else resolve(bytes);
    };
    child.on('error', (error) => reject(Error(`docker save ${ref} failed: ${error.message}`)));
    child.stdout.on('data', (chunk) => { raw += chunk.length; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdout.pipe(gzip);
    gzip.on('data', (chunk) => { bytes += chunk.length; });
    gzip.on('error', reject);
    gzip.on('end', () => { ended = true; settle(); });
    child.on('close', (code) => { closed = true; status = code; settle(); });
  });
};

const MISSING_IMAGE = /No such image/i;

// Only a missing image means "not built"; a daemon, socket or permission error
// must surface, otherwise an unreachable Docker hides every ceiling.
const inspectSize = (ref) => {
  let stdout;
  try {
    stdout = execFileSync('docker', ['image', 'inspect', ref, '--format', '{{.Size}}'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    const stderr = String(error.stderr ?? '');
    if (!MISSING_IMAGE.test(stderr)) throw Error(`docker image inspect ${ref} failed: ${stderr.trim() || error.message}`);
    return null;
  }
  const size = stdout.trim();
  if (!/^\d+$/.test(size)) throw Error(`Unexpected docker image size for ${ref}: ${JSON.stringify(size)}`);
  return Number(size);
};

export const probe = async (role, ref, { compressed = true } = {}) => {
  const unpacked = inspectSize(ref);
  if (unpacked === null) return { role, ref, status: 'not built' };
  const row = { role, ref, status: 'built', unpacked };
  if (compressed) {
    const fromRegistry = registryBytes(ref);
    row.compressed = fromRegistry ?? await archiveBytes(ref);
    row.compressedSource = fromRegistry !== null ? 'registry' : 'gzip-archive';
  }
  return row;
};

export const render = (rows) => {
  const cell = (value, width) => String(value).padEnd(width);
  const width = Math.max(...rows.map((row) => row.ref.length), 3);
  const lines = [`${cell('role', 10)} ${cell('tag', width)} ${cell('unpacked', 11)} ${cell('compressed', 11)} source`];
  for (const row of rows) {
    const size = (value) => (Number.isFinite(value) ? formatBytes(value) : 'n/a');
    lines.push(`${cell(row.role, 10)} ${cell(row.ref, width)} ${cell(row.status === 'built' ? size(row.unpacked) : row.status, 11)} ${cell(size(row.compressed), 11)} ${row.compressedSource ?? ''}`);
  }
  return lines.join('\n');
};

const positiveMb = (flag, value) => {
  const mb = Number(value);
  if (!Number.isFinite(mb) || mb <= 0) throw Error(`Invalid ${flag} ${value} (expected a positive number of MB)`);
  return mb;
};

export const parseArgs = (argv) => {
  const images = [];
  const budgets = new Map();
  const options = { maxMb: null, metric: 'unpacked', compressed: true, json: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const take = () => {
      const value = argv[++i];
      if (value === undefined) throw Error(`Missing value for ${flag}`);
      return value;
    };
    if (flag === '--image') images.push(...parsePairs([take()], 'role=ref').map(({ name, target }) => ({ role: name, ref: target })));
    else if (flag === '--budget') for (const { name, target } of parsePairs([take()], '--budget role=mb')) budgets.set(name, positiveMb(`--budget ${name}=${target}`, target));
    else if (flag === '--max-mb') options.maxMb = positiveMb('--max-mb', take());
    else if (flag === '--metric') options.metric = take();
    else if (flag === '--no-compressed') options.compressed = false;
    else if (flag === '--json') options.json = true;
    else throw Error(`Unknown argument: ${flag}`);
  }
  if (images.length === 0) throw Error('At least one --image role=ref is required');
  const roles = new Set(images.map(({ role }) => role));
  for (const role of budgets.keys()) {
    if (!roles.has(role)) throw Error(`Unknown budget role: ${role} (declared: ${[...roles].join(', ')})`);
  }
  if (!['unpacked', 'compressed'].includes(options.metric)) throw Error(`Unsupported metric: ${options.metric}`);
  return { images, budgets, ...options };
};

export async function main(argv) {
  const { images, budgets, maxMb, metric, compressed, json } = parseArgs(argv);
  const rows = await Promise.all(images.map(({ role, ref }) => probe(role, ref, { compressed })));
  const violations = evaluate(rows, { budgets, maxMb, metric });
  const ceilings = [maxMb === null ? null : `max-mb ${maxMb} MB`,
    ...[...budgets].map(([role, mb]) => `${role} ${mb} MB`)].filter(Boolean);
  if (json) {
    console.log(JSON.stringify({ metric, rows, violations }, null, 2));
  } else {
    console.log(render(rows));
    console.log('\nunpacked = `docker image inspect .Size`; compressed = registry manifest layer sum, else gzip of `docker save`');
    console.log(`sizes are decimal MB; ceiling metric: ${metric}; ceiling: ${ceilings.length > 0 ? ceilings.join(', ') : 'none'}`);
    for (const violation of violations) {
      console.log(`budget exceeded: ${violation.role} ${violation.ref} ${violation.metric} ${violation.mb.toFixed(1)} MB > ${violation.ceiling} MB`);
    }
  }
  if (violations.length > 0) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv.slice(2));
}
