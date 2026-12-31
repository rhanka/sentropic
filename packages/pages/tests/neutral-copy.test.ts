import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SHELL_SRC_DIR = fileURLToPath(new URL('../shell/svelte/src/', import.meta.url));
const DEPLOY_DIR = fileURLToPath(new URL('../deploy/', import.meta.url));

// Hashes of third-party names that must never appear in the interface or deploy docs.
const FORBIDDEN_TOKEN_HASHES: ReadonlySet<string> = new Set([
  '844860fcc417d90e108e479c921ff0825f2d4fd82a3623d77b929e6b9d9a16d9',
  '36aa04f4333ebc94260a496b27815226e288d9f946e5eca92362e42c09626290',
  '5679221e6385cfafafc0432c192f6d7f7f41548b9e714bf69490ba2063b16ad2',
]);

const SHELL_EXTENSIONS: ReadonlySet<string> = new Set(['.svelte', '.ts', '.html']);
const DEPLOY_EXTENSIONS: ReadonlySet<string> = new Set(['.md', '.yaml', '.example']);

function collectFiles(dir: string, extensions: ReadonlySet<string>): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...collectFiles(path, extensions));
    else if (extensions.has(extname(entry.name).toLowerCase())) files.push(path);
  }
  return files;
}

function tokenHashes(text: string): string[] {
  const hashes: string[] = [];
  for (const token of text.toLowerCase().match(/[a-z0-9-]+/g) ?? []) {
    hashes.push(createHash('sha256').update(token).digest('hex'));
  }
  return hashes;
}

function forbiddenHashes(text: string): string[] {
  return tokenHashes(text).filter((hash) => FORBIDDEN_TOKEN_HASHES.has(hash));
}

test('shell interface and deploy docs contain no third-party name', () => {
  const files = [
    ...collectFiles(SHELL_SRC_DIR, SHELL_EXTENSIONS),
    ...collectFiles(DEPLOY_DIR, DEPLOY_EXTENSIONS),
  ];
  assert.ok(files.length > 0, 'guard must scan at least one file');
  const offenders: string[] = [];
  for (const file of files) {
    const hits = forbiddenHashes(readFileSync(file, 'utf8'));
    if (hits.length > 0) offenders.push(`${file} (${hits.join(', ')})`);
  }
  assert.deepEqual(offenders, [], 'third-party name found in the interface or deploy docs');
});

test('detector flags a token assembled at runtime', () => {
  // Assembled from char codes so no third-party name is ever written in clear.
  const synthetic = String.fromCharCode(105, 109, 109, 111);
  const hits = forbiddenHashes(`prefix ${synthetic} suffix`);
  assert.equal(hits.length, 1);
  assert.ok(FORBIDDEN_TOKEN_HASHES.has(hits[0]));
});

test('detector passes ordinary copy', () => {
  assert.deepEqual(forbiddenHashes('Publiez des pages et partagez-les, puis lisez-les sur mobile.'), []);
});

test('the landing copy speaks in tu form', () => {
  const source = readFileSync(join(SHELL_SRC_DIR, 'Upload.svelte'), 'utf8');
  assert.ok(source.includes('Publie des pages et des dossiers de décision, partage-les, et lis-les sur mobile.'));
  assert.ok(source.includes('Connexion avec ton compte Sentropic.'));
  assert.ok(source.includes('Impossible de vérifier ta connexion.'));
  assert.ok(!/Publiez|partagez-les|votre compte|votre connexion/.test(source));
});
