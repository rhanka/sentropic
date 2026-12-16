// Vendored from sentropic-apps `tools/lint-repo.mjs` at origin/main (RC4
// restore of the pipeline/workflow contract suites). Only the yaml loader
// line differs: it resolves the package-local node_modules install instead
// of the sentropic-apps CI environment path.
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, join, relative } from 'node:path';

const { parseAllDocuments } = createRequire(new URL('../../node_modules/yaml/package.json', import.meta.url))('yaml');
const root = process.argv[2] ?? process.cwd();
const ignored = new Set([
  '.git', '.tmp', 'tmp', '.h2a', '.claude', '.codex', '.agents', '.aws',
  'node_modules', 'dist', 'build', 'coverage',
]);
const pinned = /^.+@sha256:[a-f0-9]{64}$/;
const python = /^(?:python(?:[23](?:\.\d+)?)?|pip(?:[23](?:\.\d+)?)?|uv|uvx)$/i;
const attribution = /^\s*(?:co-authored-by|claude-session|generated-by)\s*:|generated\s+(?:with|by)\s+\[?(?:ai\b|claude|codex|gemini|antigravity|mistral\s+vibe|vibe|muse|copilot|cursor)|claude\.com\/claude-code|claude\.ai\/code\/session_|🤖/i;
const secretKey = /(?:^|[-_])(?:password|passwd|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|credentials?)(?:$|[-_])/i;
const secretMetadataSuffix = /_(?:ENDPOINT|URL|TTL|TTL_SECONDS|NAME|REF|FILE|PATH|ISSUER)$/i;
let violations = 0;

function report(path, rule, message) {
  console.error(path + ': ' + message + ' [' + rule + ']');
  violations += 1;
}

function checkImage(path, image) {
  if (image !== 'scratch' && !pinned.test(image)) {
    report(path, 'image-digest', 'container image must include a full @sha256 digest');
  }
}

const dockerValueOptions = new Set([
  '-a', '-e', '-h', '-l', '-m', '-p', '-u', '-v', '-w',
  '--add-host', '--attach', '--cap-add', '--cap-drop', '--cidfile', '--cpus',
  '--device', '--dns', '--entrypoint', '--env', '--env-file', '--group-add',
  '--hostname', '--label', '--label-file', '--memory', '--mount', '--name',
  '--network', '--pid', '--platform', '--publish', '--pull', '--restart',
  '--security-opt', '--tmpfs', '--user', '--volume', '--workdir',
]);

function checkWords(path, words, hostMake) {
  while (/^(?:!|if|then|elif|else|do|exec|command|env|sudo|time|[A-Za-z_]\w*=.*)$/.test(words[0] ?? '')) {
    const wrapper = words.shift();
    if (wrapper === 'env' || wrapper === 'sudo') {
      while (words[0]?.startsWith('-')) words.shift();
    }
  }

  const command = basename((words.shift() ?? '').replace(/^[@+-]+/, ''));
  if (python.test(command)) {
    report(path, 'python-command', 'Python tooling invocation is forbidden');
  }
  if (hostMake && /^(?:npm|npx|node)$/.test(command)) {
    report(path, 'host-node', 'run npm, npx, and node inside a container');
  }
  if (/^(?:sh|bash|ash|dash)$/.test(command)) {
    const option = words.findIndex((word) => /^-[a-z]*c[a-z]*$/.test(word));
    if (option >= 0 && words[option + 1]) checkShell(path, words[option + 1], hostMake);
  }
  if ((command === 'xargs' || command === 'busybox') && words.length) {
    while (words[0]?.startsWith('-')) words.shift();
    checkWords(path, words, hostMake);
  }
  if (command !== 'docker') return;

  if (words[0] === 'container' || words[0] === 'image') words.shift();
  const action = words.shift();
  if (!['run', 'create', 'pull'].includes(action)) return;
  while (words[0]?.startsWith('-')) {
    const option = words.shift();
    if (option === '--') break;
    if (dockerValueOptions.has(option)) words.shift();
  }
  if (words.length) checkImage(path, words.shift());
  checkWords(path, words, false);
}

function checkShell(path, script, hostMake = false) {
  // Keep quoted shell scripts together so only their interpreter checks their contents.
  const tokens = script.match(/(?:[^\s;&|<>"'()]+|"[^"]*"|'[^']*')+|[\n;&|()]+|[<>]+/g) ?? [];
  let words = [];
  let redirect = false;
  let comment = false;
  for (const token of tokens) {
    if (comment && !token.includes('\n')) continue;
    comment = false;
    if (/^[\n;&|()]+$/.test(token)) {
      checkWords(path, words, hostMake);
      words = [];
      redirect = false;
    } else if (/^[<>]+$/.test(token)) {
      redirect = true;
    } else if (redirect) {
      redirect = false;
    } else if (token.startsWith('#')) {
      comment = true;
    } else {
      words.push(token.replace(/^(["'])([\s\S]*)\1$/, '$2'));
    }
  }
  checkWords(path, words, hostMake);
}

function checkMake(path, content) {
  const lines = content.replace(/\\\n\s*/g, ' ').split('\n');
  const variables = new Map();
  for (const line of lines) {
    const assignment = /^(?:override\s+|export\s+)*(\w+)\s*[:?+]?=\s*(.*)$/.exec(line);
    if (assignment) variables.set(assignment[1], assignment[2]);
  }
  function expand(line, active = new Set()) {
    return line.replace(/(?<!\$)\$\((\w+)\)|(?<!\$)\$\{(\w+)\}/g, (reference, paren, brace) => {
      const name = paren ?? brace;
      if (active.has(name) || !variables.has(name)) return reference;
      return expand(variables.get(name), new Set([...active, name]));
    });
  }
  for (const line of lines) {
    if (line.startsWith('\t')) checkShell(path, expand(line.trim().replace(/^[@+-]+/, '')).replaceAll('$$', '$'), true);
    for (const call of line.matchAll(/\$\((?:shell|!)[ \t]+([^)]*)\)/g)) {
      checkShell(path, expand(call[1]), true);
    }
    const shellAssignment = /^\s*(?:override\s+|export\s+)*\w+\s*!=\s*(.*)$/.exec(line);
    if (shellAssignment) checkShell(path, expand(shellAssignment[1]), true);
  }
}

function checkDockerfile(path, content) {
  const stages = new Set();
  for (const line of content.replace(/\\\n\s*/g, ' ').split('\n')) {
    const frontend = /^\s*#\s*syntax\s*=\s*(\S+)/i.exec(line);
    if (frontend) checkImage(path, frontend[1]);
    const from = /^\s*FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i.exec(line);
    if (from) {
      if (!stages.has(from[1].toLowerCase())) checkImage(path, from[1]);
      if (from[2]) stages.add(from[2].toLowerCase());
    }
    const copy = /^\s*COPY\s+(?:--(?!from=)\S+\s+)*--from=(\S+)/i.exec(line);
    if (copy && !stages.has(copy[1].toLowerCase()) && !/^\d+$/.test(copy[1])) {
      checkImage(path, copy[1]);
    }
    const instruction = /^\s*(?:RUN|CMD|ENTRYPOINT)\s+(?:--\S+\s+)*(.*)/i.exec(line);
    if (instruction) {
      const command = instruction[1];
      if (command.startsWith('[')) checkWords(path, JSON.parse(command), false);
      else checkShell(path, command);
    }
  }
}

function isSecretKey(key) {
  return secretKey.test(key) && !secretMetadataSuffix.test(key);
}

function raw(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return false;
  const text = String(value).trim();
  return text !== '' &&
    !/^(?:\$\{[^}:]+(?::-)?\}|\$[A-Za-z_]\w*|\{\{\s*[^{}]+\s*\}\})$/.test(text) &&
    !/^\$\{\{(?:[^'}]|'(?:[^']|'')*'(?!')|\}(?!\}))+\}\}$/.test(text);
}

function checkManifest(path, object, field) {
  if (!object || typeof object !== 'object') return;
  if (object.kind === 'Secret') {
    for (const values of [object.data, object.stringData]) {
      if (Object.values(values ?? {}).some(raw)) {
        report(path, 'raw-secret', 'Secret data must come from a reference');
      }
    }
  }
  for (const generator of object.secretGenerator ?? []) {
    if (generator.literals?.some((entry) => raw(String(entry).split('=').slice(1).join('=')))) {
      report(path, 'raw-secret', 'secretGenerator cannot embed literal values');
    }
  }
  if (object.kind === 'Kustomization') {
    for (const image of object.images ?? []) {
      const name = image.newName ?? image.name ?? '';
      checkImage(path, image.digest ? name + '@' + image.digest : image.newTag ? name + ':' + image.newTag : name);
    }
  }

  if (isSecretKey(object.name ?? '') && raw(object.value)) {
    report(path, 'raw-secret', 'secret environment variable must use a reference');
  }
  for (const [key, value] of Object.entries(object)) {
    if ((key === 'image' || key === 'container') && typeof value === 'string') checkImage(path, value);
    if (key === 'uses' && typeof value === 'string' && value.startsWith('docker://')) checkImage(path, value.slice(9));
    if ((key === 'run' || key === 'command' || key === 'entrypoint') && typeof value === 'string') checkShell(path, value);
    if ((key === 'command' || key === 'entrypoint') && Array.isArray(value)) checkWords(path, [...value], false);
    const oidcPermission = field === 'permissions' && key === 'id-token' && value === 'write';
    if (isSecretKey(key) && raw(value) && !oidcPermission && !['type', 'kind', 'name', 'key'].includes(key)) {
      report(path, 'raw-secret', 'secret key must use a reference');
    }
    if (key === 'environment' && Array.isArray(value)) {
      for (const entry of value) {
        if (typeof entry !== 'string') continue;
        const [name, ...parts] = entry.split('=');
        if (isSecretKey(name) && raw(parts.join('='))) {
          report(path, 'raw-secret', 'secret environment variable must use a reference');
        }
      }
    }
    checkManifest(path, value, key);
  }
}

function checkSource(path, content) {
  if (/(?:^|\/)(?:tests?|__tests__)(?:\/|$)|\.(?:test|spec)\.[^.]+$/.test(path)) return;
  const imports = /(?:\b(?:import|export)\s+(?:[^;]*?\s+from\s*)?|\b(?:import|require)\s*\(\s*|\bfrom\s*)["']([^"'\n]+)["']/g;
  for (const match of content.matchAll(imports)) {
    if (/(?:^|\/)tests\/fixtures(?:\/|$)/.test(match[1])) {
      report(path, 'fixture-import', 'production source imports a test fixture');
    }
  }
}

function scan(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (ignored.has(entry.name)) continue;
    const absolute = join(directory, entry.name);
    const path = relative(root, absolute);
    if (entry.isDirectory()) {
      scan(absolute);
      continue;
    }
    const name = entry.name;
    if (/\.py$/i.test(name)) report(path, 'python-file', 'Python file is forbidden');
    // Fixture content may deliberately violate policy when scanned as part of the repository.
    if (/(?:^|\/)tests\/fixtures\//.test(path)) continue;
    if (!entry.isFile()) continue;
    if (!/^(?:GNUmakefile|[Mm]akefile(?:\..*)?|Dockerfile(?:\..*)?|Containerfile(?:\..*)?|Kustomization|.*\.(?:mk|sh|ya?ml|json|[cm]?[jt]sx?))$/.test(name)) continue;

    const content = readFileSync(absolute, 'utf8');
    try {
      if (/^(?:GNUmakefile|[Mm]akefile)(?:\..*)?$|\.mk$/.test(name)) checkMake(path, content);
      if (/^(?:Dockerfile|Containerfile)(?:\..*)?$/.test(name)) checkDockerfile(path, content);
      if (name.endsWith('.sh')) checkShell(path, content.replace(/^\s*#.*$/gm, ''));
      if (/\.ya?ml$|^Kustomization$/.test(name)) {
        for (const document of parseAllDocuments(content)) {
          if (document.errors.length) throw new Error('invalid YAML');
          checkManifest(path, document.toJS());
        }
      }
      if (name === 'package.json') {
        for (const script of Object.values(JSON.parse(content).scripts ?? {})) checkShell(path, script);
      } else if (name.endsWith('.json') && /(?:^|\/)(?:deploy|manifests|k8s)\//.test(path)) {
        checkManifest(path, JSON.parse(content));
      }
      if (/\.[cm]?[jt]sx?$/.test(name)) checkSource(path, content);
    } catch {
      report(path, 'policy-input', 'could not inspect configuration');
    }
  }
}

scan(root);
if (!process.stdin.isTTY && readFileSync(0, 'utf8').split(/\r?\n/).some((line) => attribution.test(line))) {
  report('commit message', 'attribution', 'AI attribution is forbidden');
}
if (violations) process.exitCode = 1;
else console.log('Repository policy checks passed');
