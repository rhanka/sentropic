// Proves that an installed Remote consumer holds the packed candidates because
// npm resolved them, not because their files were put there by hand:
//   node verify-packed-consumer.mjs <consumer directory> <archive>...
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';

const contracts = '@sentropic/contracts';
const [directory, ...archives] = process.argv.slice(2);
if (!directory || archives.length === 0) throw new Error('usage: verify-packed-consumer.mjs <consumer> <archive>...');
const consumer = resolve(directory);
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const problems = [];

const expectedChat = readJson(join(consumer, "package.json")).config?.chatServerCandidate;
const locks = ['package-lock.json', 'node_modules/.package-lock.json'];
const candidates = archives.map((file) => ({
  file: basename(file),
  integrity: `sha512-${createHash('sha512').update(readFileSync(file)).digest('base64')}`,
  manifest: JSON.parse(execFileSync('tar', ['-xOzf', file, 'package/package.json'], { encoding: 'utf8' })),
}));

const chat = candidates.find(({ manifest }) => manifest.name === "@sentropic/chat-server");
if (!expectedChat || chat?.manifest.version !== expectedChat) problems.push("Unexpected chat-server candidate version");
const mesh = candidates.find(({ manifest }) => manifest.name === '@sentropic/cluster-mesh');
const pinned = readJson(join(consumer, 'package.json')).config?.clusterMeshCandidate;
if (!pinned || mesh?.manifest.version !== pinned) problems.push('Unexpected cluster-mesh candidate version');

// The lock npm wrote and the tree npm recorded both name the exact archives. npm 11
// records no integrity for an archive that is also a root peer: the byte
// comparison below covers it, and a recorded integrity must still match.
for (const lock of locks) {
  const packages = existsSync(join(consumer, lock)) ? readJson(join(consumer, lock)).packages : {};
  for (const { file, integrity, manifest } of candidates) {
    const entries = Object.entries(packages).filter(([path]) => path.endsWith(`node_modules/${manifest.name}`));
    if (entries.length !== 1) problems.push(`${lock}: ${entries.length} entries for ${manifest.name}, expected one`);
    for (const [path, entry] of entries) {
      if (entry.version !== manifest.version) problems.push(`${lock}: ${path} is ${entry.version}, the candidate is ${manifest.version}`);
      if (!entry.resolved?.startsWith('file:') || basename(entry.resolved) !== file) problems.push(`${lock}: ${path} resolved to ${entry.resolved}, not to ${file}`);
      if (entry.integrity !== undefined && entry.integrity !== integrity) problems.push(`${lock}: ${path} does not carry the integrity of ${file}`);
    }
  }
}

// The installed files are the bytes of the archive, no more and no less.
const filesOf = (base) => readdirSync(base, { recursive: true })
  .filter((path) => !path.startsWith('node_modules') && statSync(join(base, path)).isFile()).sort();
for (const [index, { file, manifest }] of candidates.entries()) {
  const unpacked = mkdtempSync(join(tmpdir(), 'candidate-'));
  execFileSync('tar', ['-xzf', resolve(archives[index]), '-C', unpacked]);
  const expected = join(unpacked, 'package');
  const installed = join(consumer, 'node_modules', manifest.name);
  const names = filesOf(expected);
  if (names.join('\n') !== filesOf(installed).join('\n')) problems.push(`${manifest.name}: installed file list differs from ${file}`);
  else if (names.some((name) => !readFileSync(join(expected, name)).equals(readFileSync(join(installed, name))))) problems.push(`${manifest.name}: installed bytes differ from ${file}`);
}

// One contracts copy on disk, and the same one from every package that uses it.
const modules = join(consumer, 'node_modules');
const copies = readdirSync(modules, { recursive: true })
  .filter((path) => `/${path}`.endsWith(`/${contracts}/package.json`));
if (copies.length !== 1) problems.push(`${copies.length} installed ${contracts} copies: ${copies.join(', ')}`);
const shared = realpathSync(join(modules, contracts, 'package.json'));
const users = readdirSync(join(modules, '@sentropic')).map((name) => join(modules, '@sentropic', name, 'package.json'))
  .filter((file) => {
    const manifest = readJson(file);
    return manifest.dependencies?.[contracts] || manifest.peerDependencies?.[contracts];
  });
if (users.length < 2) problems.push(`only ${users.length} installed packages use ${contracts}`);
for (const base of [join(consumer, 'package.json'), ...users]) {
  const found = findPackageJSON(contracts, base);
  if (!found || realpathSync(found) !== shared) problems.push(`${base} resolves ${contracts} to ${found}`);
}

// Every declared range is satisfied by what is installed.
const tree = spawnSync('npm', ['ls', '--all'], { cwd: consumer, encoding: 'utf8' });
if (tree.status !== 0) problems.push(`npm ls exited ${tree.status}:\n${tree.stderr}`);

if (problems.length > 0) {
  console.error(`packed consumer is not a resolved install:\n- ${problems.join('\n- ')}`);
  process.exitCode = 1;
} else {
  for (const { manifest, integrity } of candidates) console.log(`resolved ${manifest.name}@${manifest.version} ${integrity}`);
  console.log(`one ${contracts} shared by Remote and ${users.length} installed packages`);
}
