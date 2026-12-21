import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const RHANKA_PREFIX = 'ghcr.io/rhanka/base/';
const DIGEST_RE = /^([^@\s]+)@(sha256:[0-9a-f]{64})$/;
const RHANKA_REPO_RE = /^(ghcr\.io\/rhanka\/base\/[a-z0-9-]+)(?::[a-z0-9.-]+)?$/;
const DIRECTIVE_RE = /^#\s*(syntax|escape|check)\s*=\s*(.+)$/i;
const FROM_PREFIX_RE = /^FROM(?:\s|$)/i;
const FROM_RE = /^FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?$/i;
const ARG_PREFIX_RE = /^ARG(?:\s|$)/i;
const ARG_TOKEN_RE = /^([A-Za-z_][A-Za-z0-9_]*)(?:=("[^"]*"|'[^']*'|\S*))?(?:\s+|$)/;

// Explicit list of intentional test-fixture Dockerfiles (no path-shape glob exclusion).
export const EXCLUDED_FIXTURE_DOCKERFILES = new Set([
  'packages/remote/tests/fixtures/pipeline/green/Dockerfile',
  'packages/remote/tests/fixtures/pipeline/unpinned-dockerfile/Dockerfile',
  'packages/remote/tests/fixtures/pipeline/uv-command/Dockerfile',
]);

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

function parseLogicalInstructions(content) {
  const rawLines = content.split(/\r?\n/);
  const instructions = [];
  const errors = [];
  let inDirectives = true;
  let inContinuation = false;
  let current = '';
  let startLine = 0;

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i];
    const trimmed = raw.trim();

    if (!inContinuation) {
      if (!trimmed) {
        inDirectives = false;
        continue;
      }
      if (trimmed.startsWith('#')) {
        if (inDirectives) {
          const directive = trimmed.match(DIRECTIVE_RE);
          if (directive && directive[1].toLowerCase() === 'escape' && directive[2].trim() !== '\\') {
            errors.push({ line: i + 1, message: `unsupported escape directive: ${trimmed}` });
            return { instructions, errors };
          }
          if (!directive) inDirectives = false;
        }
        continue;
      }
      inDirectives = false;
      startLine = i + 1;
    } else if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }

    const contMatch = raw.match(/(\\+)[ \t]*$/);
    const isContinued = contMatch !== null && contMatch[1].length % 2 === 1;
    if (isContinued) {
      const piece = raw.replace(/\\[ \t]*$/, '');
      current = inContinuation ? current + piece.trimStart() : piece;
      inContinuation = true;
    } else {
      current = inContinuation ? current + raw.trimStart() : raw;
      instructions.push({ line: startLine, text: current.trim(), trailingContinuation: false });
      current = '';
      startLine = 0;
      inContinuation = false;
    }
  }

  if (inContinuation) {
    instructions.push({ line: startLine, text: current.trim(), trailingContinuation: true });
  }

  return { instructions, errors };
}

function parseGlobalArg(text, globalArgs) {
  const rest = text.replace(/^ARG\s*/i, '');
  if (!rest) return false;
  let cursor = rest;
  while (cursor.length > 0) {
    const match = cursor.match(ARG_TOKEN_RE);
    if (!match) return false;
    const [, name, rawValue] = match;
    if (rawValue !== undefined) {
      globalArgs[name] = resolveArgRefs(stripQuotes(rawValue), globalArgs);
    }
    cursor = cursor.slice(match[0].length);
  }
  return true;
}

export function checkBaseImages(dockerfiles, allowlistEntries = []) {
  const errors = [];
  const digestsByKey = new Map();
  const allowSet = new Set(allowlistEntries.map(e => `${e.file}\0${e.stage || ''}\0${e.image}`));

  for (const file of Object.keys(dockerfiles).sort()) {
    const { instructions, errors: parseErrors } = parseLogicalInstructions(dockerfiles[file]);
    for (const err of parseErrors) {
      errors.push(`${file}:${err.line}: ${err.message}`);
    }
    if (parseErrors.length > 0) continue;

    // Docker scoping: only ARG declarations before the first FROM apply to FROM instructions.
    const globalArgs = {};
    const stages = new Set();
    let seenFrom = false;

    for (const { line, text, trailingContinuation } of instructions) {
      if (!seenFrom && ARG_PREFIX_RE.test(text)) {
        if (!parseGlobalArg(text, globalArgs)) {
          errors.push(`${file}:${line}: unparseable global ARG instruction: ${text}`);
        }
        continue;
      }

      if (!FROM_PREFIX_RE.test(text)) continue;
      seenFrom = true;

      if (trailingContinuation) {
        errors.push(`${file}:${line}: unparseable FROM instruction (dangling line continuation): ${text}`);
        continue;
      }

      const fromMatch = text.match(FROM_RE);
      if (!fromMatch) {
        errors.push(`${file}:${line}: unparseable FROM instruction: ${text}`);
        continue;
      }

      const rawRef = fromMatch[1];
      const stage = fromMatch[2] || '';
      const resolved = resolveArgRefs(rawRef, globalArgs);

      if (resolved.includes('\0MISSING:')) {
        errors.push(`${file}:${line}: unresolved ARG in FROM ${rawRef}`);
      } else if (resolved.toLowerCase() !== 'scratch' && !stages.has(resolved.toLowerCase())) {
        const digestMatch = resolved.match(DIGEST_RE);
        if (!digestMatch) {
          errors.push(`${file}:${line}: tag-only or unpinned FROM ${resolved}`);
        } else {
          const [, image, digest] = digestMatch;
          const key = imageKey(image);
          const prev = digestsByKey.get(key);
          if (prev && prev.digest !== digest) {
            errors.push(`${file}:${line}: conflicting digest for ${key} (${digest} vs ${prev.digest} at ${prev.loc})`);
          } else if (!prev) {
            digestsByKey.set(key, { digest, loc: `${file}:${line}` });
          }
          if (!image.startsWith(RHANKA_PREFIX)) {
            const allowKey = `${file}\0${stage}\0${image}`;
            if (!allowSet.has(allowKey)) {
              errors.push(`${file}:${line}: non-rhanka FROM ${image} (stage '${stage}') is not allowlisted`);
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
    .filter(f => f && !f.endsWith('.dockerignore') && !EXCLUDED_FIXTURE_DOCKERFILES.has(f))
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
