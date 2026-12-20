import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const RHANKA_PREFIX = 'ghcr.io/rhanka/base/';
const DIGEST_RE = /^([^@\s]+)@(sha256:[0-9a-f]{64})$/;
const RHANKA_REPO_RE = /^(ghcr\.io\/rhanka\/base\/[a-z0-9-]+)(?::[a-z0-9.-]+)?$/;
const FIXTURE_RE = /(?:^|\/)tests\/fixtures\//;

function stripQuotes(value) {
  const trimmed = value.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function resolveArgRefs(ref, args) {
  return ref.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_, braced, bare) => {
    const name = braced || bare;
    return Object.hasOwn(args, name) ? args[name] : `\0MISSING:${name}`;
  });
}

function imageKey(image) {
  const rhanka = image.match(RHANKA_REPO_RE);
  return rhanka ? rhanka[1] : image;
}

export function checkBaseImages(dockerfiles, allowlistEntries = []) {
  const errors = [];
  const digestsByKey = new Map();
  const allowSet = new Set(allowlistEntries.map(e => `${e.file}\0${e.stage || ''}\0${e.image}`));

  for (const file of Object.keys(dockerfiles).sort()) {
    const lines = dockerfiles[file].split(/\r?\n/);
    const args = {};
    const stages = new Set();

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line || line.startsWith('#')) continue;

      const argMatch = line.match(/^ARG\s+([A-Za-z_][A-Za-z0-9_]*)=(.+)$/i);
      if (argMatch) {
        args[argMatch[1]] = stripQuotes(argMatch[2]);
        continue;
      }

      const fromMatch = line.match(/^FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?$/i);
      if (!fromMatch) continue;

      const rawRef = fromMatch[1];
      const stage = fromMatch[2] || '';
      const resolved = resolveArgRefs(rawRef, args);

      if (resolved.includes('\0MISSING:')) {
        errors.push(`${file}:${i + 1}: unresolved ARG in FROM ${rawRef}`);
      } else if (resolved.toLowerCase() !== 'scratch' && !stages.has(resolved.toLowerCase())) {
        const digestMatch = resolved.match(DIGEST_RE);
        if (!digestMatch) {
          errors.push(`${file}:${i + 1}: tag-only or unpinned FROM ${resolved}`);
        } else {
          const [, image, digest] = digestMatch;
          const key = imageKey(image);
          const prev = digestsByKey.get(key);
          if (prev && prev.digest !== digest) {
            errors.push(`${file}:${i + 1}: conflicting digest for ${key} (${digest} vs ${prev.digest} at ${prev.loc})`);
          } else if (!prev) {
            digestsByKey.set(key, { digest, loc: `${file}:${i + 1}` });
          }
          if (!image.startsWith(RHANKA_PREFIX)) {
            const allowKey = `${file}\0${stage}\0${image}`;
            if (!allowSet.has(allowKey)) {
              errors.push(`${file}:${i + 1}: non-rhanka FROM ${image} (stage '${stage}') is not allowlisted`);
            }
          }
        }
      }

      if (stage) stages.add(stage.toLowerCase());
    }
  }

  return errors;
}

export function listTrackedDockerfiles() {
  const inline = process.env.BASE_IMAGES_DOCKERFILES;
  const out = inline !== undefined
    ? inline
    : execFileSync('git', ['ls-files', '*Dockerfile*'], { encoding: 'utf8' });
  return out
    .split('\n')
    .filter(f => f && !f.endsWith('.dockerignore') && !FIXTURE_RE.test(f))
    .sort();
}

function main() {
  const allowlist = JSON.parse(readFileSync('scripts/ci/base-images-allowlist.json', 'utf8'));
  const dockerfiles = {};
  for (const file of listTrackedDockerfiles()) {
    dockerfiles[file] = readFileSync(file, 'utf8');
  }
  const errors = checkBaseImages(dockerfiles, allowlist.entries ?? []);
  if (errors.length > 0) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
    return;
  }
  console.log(`PASS: checked ${Object.keys(dockerfiles).length} Dockerfiles (no tag-only refs, one digest per image, non-rhanka allowlisted)`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
