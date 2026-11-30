#!/usr/bin/env node
// Zero-Python repository guard (SJ-0s / SJ-0s-2).
// Checks tracked and non-ignored untracked files against scripts/no-python-allowlist.json:
// - Python file names (*.py, *.pyw, *.pyi, *.pyx, pyproject.toml, requirements*.txt)
// - Python interpreter calls and Python container images across shebangs, shell scripts,
//   Makefile/*.mk, workflows (.github/workflows/*.yml), Dockerfiles, YAML manifests,
//   package.json scripts, and symlinks.
// KNOWN FAIL-OPEN LIMITS: JS/TS AST process-spawn calls and non-YAML-parsed flow mappings.
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ALLOWLIST_PATH = join(ROOT, 'scripts', 'no-python-allowlist.json');
const PY_CMD_RE = /^(?:python\d*(?:\.\d+)*|pythonw|pypy\d*(?:\.\d+)*|pyw?|pip\d*(?:\.\d+)*|pipx|uvx?|poetry)(?:\.exe)?$/i;
const PY_PKG_RE = /(^|[^a-z0-9])python\d*([^a-z0-9]|$)|^pip\d*([^a-z0-9]|$)|^pypy\d*([^a-z0-9]|$)|^py\d([^a-z0-9]|$)|^python@/i;
const SHELL_RE = /^(?:ba|da|k|z|a)?sh$/i;
const SHELL_KW = new Set(['if', 'then', 'elif', 'else', 'fi', 'while', 'until', 'do', 'done', 'case', 'esac', 'export', 'local', 'readonly', 'declare', '!', '{', '}']);
const REDIR_START_RE = /^(\d+)?(>>|>|<<-|<<|<<<|<>|>&|<&|<)/;
const REDIR_OP_RE = /^(\d+)?(>>|>|<<-|<<|<<<|<>|>&|<&|<)$/;
const WRAPPERS = new Map([
  ['command', new Set()], ['exec', new Set(['-a'])], ['env', new Set(['-u', '--unset', '-C', '--chdir'])],
  ['nohup', new Set()], ['nice', new Set(['-n', '--adjustment'])], ['time', new Set(['-o', '--output', '-f', '--format'])],
  ['sudo', new Set(['-u', '-g', '-U', '-h', '-p', '-r', '-t', '-C', '--user', '--group', '--host', '--prompt'])],
  ['timeout', new Set(['-s', '--signal', '-k', '--kill-after'])], ['stdbuf', new Set(['-o', '-e', '--output', '--error'])],
  ['xargs', new Set(['-n', '-P', '-I', '-s', '-a', '-d', '-E', '--max-args', '--max-procs'])],
  ['cross-env', new Set()], ['dotenv', new Set(['-e', '-v', '-c', '--'])], ['setsid', new Set()], ['concurrently', new Set(['-n', '-c', '-m'])],
]);
const DOCKER_VAL_FLAGS = new Set(['-u', '-e', '-v', '-w', '-p', '-l', '-m', '--user', '--env', '--volume', '--mount', '--workdir', '--name', '--label', '--network', '--memory', '--cpus', '--pids-limit', '--entrypoint']);
const INSTALL_PAIR = new Set(['apk:add', 'apt-get:install', 'apt:install', 'dnf:install', 'yum:install', 'zypper:install', 'brew:install']);

function assertValidRelPath(entry, label) {
  if (typeof entry !== 'string' || entry.length === 0 || entry.startsWith('/') || entry.includes('\\') || entry.split('/').includes('..') || /[*?[\]{}]/.test(entry)) {
    throw new Error(`invalid allowlist ${label} (exact relative path required): ${String(entry)}`);
  }
}

export function loadAllowlist(path = ALLOWLIST_PATH) {
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.allowedPaths)) {
    throw new Error('no-python-allowlist.json must contain an "allowedPaths" array');
  }
  for (const entry of parsed.allowedPaths) assertValidRelPath(entry, 'entry');
  const invocations = [];
  if (parsed.allowedInvocations !== undefined) {
    if (!Array.isArray(parsed.allowedInvocations)) throw new Error('"allowedInvocations" must be an array');
    for (const item of parsed.allowedInvocations) {
      if (!item || typeof item !== 'object' || typeof item.text !== 'string' || !item.text.trim()) {
        throw new Error('invalid allowedInvocations item (requires file and non-empty text)');
      }
      if (item.count !== undefined && (!Number.isInteger(item.count) || item.count < 1)) {
        throw new Error('invalid allowedInvocations count (positive integer required)');
      }
      assertValidRelPath(item.file, 'invocation file');
      invocations.push({ file: item.file, text: item.text.trim(), count: item.count ?? 1, observed: 0 });
    }
  }
  return { paths: new Set(parsed.allowedPaths), invocations };
}

export function isPythonPath(rel) {
  if (/\.(py|pyw|pyi|pyx)$/i.test(rel)) return true;
  const base = basename(rel).toLowerCase();
  return base === 'pyproject.toml' || (base.startsWith('requirements') && base.endsWith('.txt'));
}

export function findHits(rels, allowed) {
  const set = allowed instanceof Set ? allowed : allowed.paths;
  return rels.filter((rel) => rel !== '' && !set.has(rel) && isPythonPath(rel));
}

const stripQuotes = (w) => {
  const s = w.startsWith('$') && (w[1] === "'" || w[1] === '"') ? w.slice(1) : w;
  if (s.length >= 2 && s[0] === s[s.length - 1] && (s[0] === "'" || s[0] === '"')) {
    return s[0] === "'" ? s.slice(1, -1) : s.slice(1, -1).replace(/\\(.)/gs, '$1');
  }
  return s.replace(/\\(.)/gs, '$1');
};
const cmdBase = (w) => stripQuotes(w).split(/[\\/]/).at(-1) || '';
export const isPythonCommandWord = (w) => PY_CMD_RE.test(cmdBase(w));
export const isPythonImage = (ref) => {
  const last = stripQuotes(ref).split('@')[0].split('/').at(-1) || '';
  const [name, tag = ''] = last.split(':');
  return /^(?:python\d*(?:\.\d+)*|pypy\d*|py\d|uv|poetry|pipx|miniconda\d*|anaconda\d*|miniforge\d*|mambaforge\d*)(?:$|[-_.])/i.test(name)
    || /(?:^|[-_])(?:python\d*|pypy\d*|miniconda\d*|anaconda\d*|miniforge\d*|mambaforge\d*)(?:$|[-_.])/i.test(name)
    || /^python\d/i.test(tag);
};

function readBalanced(text, start, openCh, closeCh) {
  let i = start + (openCh === '$(' ? 2 : 1), depth = 1, sq = false, dq = false;
  while (i < text.length && depth > 0) {
    const c = text[i++];
    if (sq) { if (c === "'") sq = false; }
    else if (dq) { if (c === '\\') i++; else if (c === '"') dq = false; }
    else if (c === "'") sq = true; else if (c === '"') dq = true;
    else if (openCh === '$(' && c === '$' && text[i] === '(') { depth++; i++; }
    else if (c === openCh) depth++; else if (c === closeCh) depth--;
  }
  return [text.slice(start + (openCh === '$(' ? 2 : 1), Math.max(i - 1, start + 1)), i];
}
const splitWords = (seg) => seg.match(/(?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|[^\s'"\\])+/g) || [];
function segmentInvokesPython(seg) {
  let words = splitWords(seg), i = 0;
  if (words[0] === 'for') return false;
  while (i < words.length) {
    const raw = words[i++], u = stripQuotes(raw);
    if (/^[A-Za-z_][A-Za-z0-9_]*\+?=/i.test(raw) || SHELL_KW.has(u)) continue;
    if (REDIR_START_RE.test(u)) { if (REDIR_OP_RE.test(u) && i < words.length) i++; continue; }
    const low = cmdBase(raw).toLowerCase();
    if (isPythonCommandWord(raw)) return true;
    if (low === 'docker' && (words[i] === 'run' || words[i] === 'exec')) {
      const sub = words[i++];
      while (i < words.length && stripQuotes(words[i]).startsWith('-')) {
        const f = stripQuotes(words[i++]); if (f === '--') break;
        if (DOCKER_VAL_FLAGS.has(f) && i < words.length) i++;
      }
      if (i < words.length && sub === 'run' && isPythonImage(words[i])) return true;
      i++; continue;
    }
    if (SHELL_RE.test(low)) {
      let hasC = false;
      while (i < words.length && /^[+-]./.test(stripQuotes(words[i]))) {
        const opt = stripQuotes(words[i++]), fl = /^[+-]([a-zA-Z]+)$/.exec(opt)?.[1] ?? '';
        if (opt === '--') break;
        if (opt.startsWith('-') && (fl.includes('c') || opt === '--command')) hasC = true;
        if (/[oO]$/.test(fl) || /^--(?:rcfile|init-file)$/.test(opt)) i++;
      }
      return hasC && words[i] ? scanShellSnippet(stripQuotes(words[i])) : false;
    }
    const vFlags = WRAPPERS.get(low);
    if (!vFlags) return false;
    while (i < words.length && stripQuotes(words[i]).startsWith('-')) {
      const opt = stripQuotes(words[i++]); if (opt === '--') break;
      if (low === 'command' && /^-[vV]$/.test(opt)) return false;
      const sp = low === 'env' && /^(?:-[a-zA-Z]*?S(.*)|--split-string(?:=(.*))?)$/s.exec(opt);
      if (sp) { const a = (sp[2] ?? (sp[1] || undefined)) ?? (words[i] ? stripQuotes(words[i++]) : undefined); if (a) { words = [...splitWords(a), ...words.slice(i)]; i = 0; } continue; }
      if (vFlags.has(opt) && i < words.length) i++;
    }
  }
  return false;
}
export function scanShellSnippet(text) {
  const segs = []; let hit = false, cur = '', i = 0, sq = false, dq = false;
  while (i < text.length) {
    const c = text[i];
    if (sq) { cur += c; if (c === "'") sq = false; i++; continue; }
    if (dq && c === '\\' && i + 1 < text.length) { cur += c + text[i + 1]; i += 2; continue; }
    if (c === '$' && text[i + 1] === '(') { const [sub, end] = readBalanced(text, i, '$(', ')'); if (scanShellSnippet(sub)) hit = true; cur += ' '; i = end; continue; }
    if (c === '`') { const e = text.indexOf('`', i + 1); if (scanShellSnippet(text.slice(i + 1, e < 0 ? text.length : e))) hit = true; cur += ' '; i = e < 0 ? text.length : e + 1; continue; }
    if (c === '"') { dq = !dq; cur += c; i++; continue; }
    if (!dq && c === "'") { sq = true; cur += c; i++; continue; }
    if (!dq && c === '\\' && i + 1 < text.length) { cur += c + text[i + 1]; i += 2; continue; }
    if (!dq && c === '#' && (i === 0 || /[\s;|&(){}!;\n]/.test(text[i - 1]))) { while (i < text.length && text[i] !== '\n') i++; continue; }
    if (!dq && ((c === '&' && text[i + 1] === '&') || (c === '|' && text[i + 1] === '|'))) { segs.push(cur); cur = ''; i += 2; continue; }
    if (!dq && ';|&\n()'.includes(c)) { segs.push(cur); cur = ''; i++; continue; }
    cur += c; i++;
  }
  return hit || [...segs, cur].some(segmentInvokesPython);
}
export function scanFileInvocations(rel, content) {
  const hits = [], push = (line, text) => hits.push({ file: rel, line, text: text.trim().slice(0, 220) });
  const lines = content.split('\n'), first = lines[0] ?? '';
  let shellShebang = false;
  if (first.startsWith('#!')) {
    const sb = first.slice(2).trim();
    if (scanShellSnippet(sb)) push(1, first);
    shellShebang = SHELL_RE.test(cmdBase(splitWords(sb)[0] ?? '')) || /\b(?:ba|da|k|z|a)?sh\b/.test(sb);
  }
  if (/\.(?:sh|bash|zsh|ksh)$/i.test(rel) || shellShebang) {
    lines.forEach((l, idx) => { if (!/^\s*(#|$)/.test(l) && scanShellSnippet(l)) push(idx + 1, l); });
  }
  return hits;
}

function readInventoryFile(filePath) {
  return [...new Set(readFileSync(filePath, 'utf8').split('\0').filter(Boolean))];
}

function listFiles() {
  let tracked, untracked;
  if (process.env.NO_PYTHON_TRACKED_FILE) {
    tracked = readInventoryFile(process.env.NO_PYTHON_TRACKED_FILE);
    untracked = process.env.NO_PYTHON_UNTRACKED_FILE ? readInventoryFile(process.env.NO_PYTHON_UNTRACKED_FILE) : [];
  } else {
    const runGit = (...opts) => spawnSync('git', ['-C', ROOT, 'ls-files', ...opts, '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    const t = runGit('--cached'), u = runGit('--others', '--exclude-standard');
    if (t.status !== 0 || u.status !== 0) throw new Error('cannot prove zero-python: git ls-files failed and NO_PYTHON_TRACKED_FILE is unset');
    tracked = [...new Set(t.stdout.split('\0').filter(Boolean))];
    untracked = [...new Set(u.stdout.split('\0').filter(Boolean))];
  }
  if (tracked.length === 0 || !tracked.includes('scripts/check-no-python.mjs')) {
    throw new Error('cannot prove zero-python: tracked inventory is empty or missing scripts/check-no-python.mjs');
  }
  return { tracked, untracked };
}

function main() {
  const allowed = loadAllowlist();
  const { tracked, untracked } = listFiles();
  const all = [...new Set([...tracked, ...untracked])];
  const pathHits = findHits(all, allowed.paths);
  let invHits = [];
  for (const rel of all) {
    if (rel === 'scripts/no-python-allowlist.json') continue;
    let buf;
    try { buf = readFileSync(join(ROOT, rel)); } catch { invHits.push({ file: rel, line: 1, text: '<unreadable file>' }); continue; }
    if (!buf.subarray(0, 8192).includes(0)) invHits = invHits.concat(scanFileInvocations(rel, buf.toString('utf8')));
  }
  const unexcusedInv = invHits.filter((h) => {
    const match = allowed.invocations.find((e) => e.file === h.file && e.text === h.text && e.observed < e.count);
    if (match) { match.observed++; return false; }
    return true;
  });
  const stale = allowed.invocations.filter((e) => e.observed === 0);
  if (pathHits.length === 0 && unexcusedInv.length === 0 && stale.length === 0) {
    const suffix = allowed.invocations.length ? `, ${allowed.invocations.length} allowlisted invocations` : '';
    console.log(`✓ ZERO PYTHON OK (0 unexcused, ${allowed.paths.size} allowlisted data paths${suffix})`);
    return;
  }
  if (pathHits.length) {
    console.error(`check-no-python: unexcused Python paths (${pathHits.length}):`);
    for (const hit of pathHits) console.error(`  ${hit}`);
  }
  if (unexcusedInv.length) {
    console.error(`check-no-python: unexcused Python invocations (${unexcusedInv.length}):`);
    for (const h of unexcusedInv) console.error(`  ${h.file}:${h.line}: ${h.text}`);
  }
  for (const s of stale) console.error(`check-no-python: stale allowlist invocation (${s.file}: ${s.text})`);
  process.exit(1);
}

if (process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) {
  try { main(); } catch (err) { console.error(`check-no-python: ${err.message}`); process.exit(1); }
}
