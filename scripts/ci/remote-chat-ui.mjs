// Consume exactly the guarded archive built from the checkout. Never run a
// dependency solver here: the browser must use Remote's locked Svelte runtime.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readPackedManifest } from './publishable-manifests.mjs';

const [source, remote, directory, target] = process.argv.slice(2);
const { name, version } = JSON.parse(readFileSync(source));
const { config } = JSON.parse(readFileSync(remote));
if (name !== '@sentropic/chat-ui' || typeof version !== 'string' || !version || version !== config.chatUiCandidate) {
  throw new Error(`Remote expects @sentropic/chat-ui@${config.chatUiCandidate}, checkout has ${name}@${version}`);
}

const archives = readdirSync(directory).filter(file => file.endsWith('.tgz'));
if (archives.length !== 1) throw new Error('Expected exactly one chat-ui archive in ' + directory);
const archive = readFileSync(join(directory, archives[0]));
const digest = createHash('sha256').update(archive).digest('hex');
if (digest !== config.chatUiSha256) throw new Error(`Unexpected ${name}@${version} SHA-256: ${digest}`);
const packed = readPackedManifest(archive);
if (packed.name !== name || packed.version !== version || !packed.main?.startsWith('./dist/')) {
  throw new Error(`Expected the dist package for ${name}@${version}, got ${packed.name}@${packed.version}`);
}

if (target) {
  mkdirSync(dirname(target), { recursive: true });
  mkdirSync(target); // Refuse an existing workspace link or a stale installation.
  execFileSync('tar', ['-xzf', '-', '-C', target, '--strip-components=1'], { input: archive });
  const files = readdirSync(target, { recursive: true });
  if (files.some(file => file.split('/').includes('node_modules')) || files.includes('src')) {
    throw new Error('chat-ui must contain neither dependencies nor workspace sources');
  }
  for (const file of ['dist/index.js', 'dist/theme/chat-ui.css', 'dist/pane/pane.js', 'dist/pane/pane.css']) {
    if (!existsSync(join(target, file))) throw new Error('Missing packed chat-ui file ' + file);
  }
}
