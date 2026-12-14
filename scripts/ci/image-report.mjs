import { execFileSync } from 'node:child_process';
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

export const evaluate = (rows, { budgets = new Map(), maxMb = null, metric = 'unpacked' } = {}) => rows
  .filter((row) => row.status === 'built' && Number.isFinite(row[metric]))
  .map((row) => ({ role: row.role, ref: row.ref, mb: row[metric] / MB, ceiling: budgets.get(row.role) ?? maxMb, metric }))
  .filter((entry) => entry.ceiling != null && entry.mb > entry.ceiling);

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

const archiveBytes = (ref) => {
  if (!REF.test(ref)) throw Error(`Refusing unsafe image ref: ${ref}`);
  const bytes = Number(execFileSync('sh', ['-c', `docker save ${ref} | gzip -1 | wc -c`],
    { encoding: 'utf8', timeout: 900000 }).trim());
  return Number.isFinite(bytes) && bytes > 0 ? bytes : null;
};

export const probe = (role, ref, { compressed = true } = {}) => {
  let unpacked;
  try {
    unpacked = Number(execFileSync('docker', ['image', 'inspect', ref, '--format', '{{.Size}}'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
  } catch {
    return { role, ref, status: 'not built' };
  }
  const row = { role, ref, status: 'built', unpacked };
  if (compressed) {
    const fromRegistry = registryBytes(ref);
    row.compressed = fromRegistry ?? archiveBytes(ref);
    row.compressedSource = fromRegistry !== null ? 'registry' : row.compressed === null ? 'none' : 'gzip-archive';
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
    else if (flag === '--budget') for (const { name, target } of parsePairs([take()], 'role=mb')) budgets.set(name, Number(target));
    else if (flag === '--max-mb') options.maxMb = Number(take());
    else if (flag === '--metric') options.metric = take();
    else if (flag === '--no-compressed') options.compressed = false;
    else if (flag === '--json') options.json = true;
    else throw Error(`Unknown argument: ${flag}`);
  }
  if (images.length === 0) throw Error('At least one --image role=ref is required');
  if (!['unpacked', 'compressed'].includes(options.metric)) throw Error(`Unsupported metric: ${options.metric}`);
  return { images, budgets, ...options };
};

export async function main(argv) {
  const { images, budgets, maxMb, metric, compressed, json } = parseArgs(argv);
  const rows = images.map(({ role, ref }) => probe(role, ref, { compressed }));
  const violations = evaluate(rows, { budgets, maxMb, metric });
  if (json) {
    console.log(JSON.stringify({ metric, rows, violations }, null, 2));
  } else {
    console.log(render(rows));
    console.log('\nunpacked = `docker image inspect .Size`; compressed = registry manifest layer sum, else gzip of `docker save`');
    console.log(`sizes are decimal MB; ceiling metric: ${metric}; ceiling: ${maxMb ?? 'none'}`);
    for (const violation of violations) {
      console.log(`budget exceeded: ${violation.role} ${violation.ref} ${violation.metric} ${violation.mb.toFixed(1)} MB > ${violation.ceiling} MB`);
    }
  }
  if (violations.length > 0) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv.slice(2));
}
