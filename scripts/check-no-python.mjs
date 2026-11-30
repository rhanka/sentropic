#!/usr/bin/env node
// Zero-Python repository guard (SJ-0s / SJ-0s-2).
// Checks tracked and non-ignored untracked files against scripts/no-python-allowlist.json:
// - Python file names (*.py, *.pyw, *.pyi, *.pyx, pyproject.toml, requirements*.txt)
// - Python interpreter calls and Python container images across shebangs, shell scripts,
//   Makefile/*.mk, workflows (.github/workflows/*.yml), Dockerfiles, YAML manifests,
//   package.json scripts, and symlinks.
// KNOWN FAIL-OPEN LIMITS: JS/TS AST process-spawn calls and non-YAML-parsed flow mappings.
import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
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
function segmentInvokesPython(seg, wantShell = false) {
  let words = splitWords(seg), i = 0;
  if (words[0] === 'for') return false;
  while (i < words.length) {
    const raw = words[i++], u = stripQuotes(raw);
    if (/^[A-Za-z_][A-Za-z0-9_]*\+?=/i.test(raw) || SHELL_KW.has(u)) continue;
    if (REDIR_START_RE.test(u)) { if (REDIR_OP_RE.test(u) && i < words.length) i++; continue; }
    const low = cmdBase(raw).toLowerCase();
    if (wantShell && SHELL_RE.test(low)) return true;
    if (!wantShell && isPythonCommandWord(raw)) return true;
    if (!wantShell && words[i] && INSTALL_PAIR.has(`${low}:${stripQuotes(words[i]).toLowerCase()}`)) {
      return words.slice(i + 1).some((w) => !w.startsWith('-') && (isPythonCommandWord(w) || PY_PKG_RE.test(cmdBase(w))));
    }
    if (!wantShell && low === 'find') {
      const idx = words.findIndex((w, k) => k >= i && /^-exec(dir)?$/.test(stripQuotes(w)));
      if (idx >= 0) { i = idx + 1; continue; }
      return false;
    }
    if (low === 'docker' && (words[i] === 'run' || words[i] === 'exec')) {
      const sub = words[i++];
      while (i < words.length && stripQuotes(words[i]).startsWith('-')) {
        const f = stripQuotes(words[i++]); if (f === '--') break;
        if (!wantShell && f.startsWith('--entrypoint=') && isPythonCommandWord(f.slice(13))) return true;
        if (!wantShell && f === '--entrypoint' && words[i] && isPythonCommandWord(words[i])) return true;
        if (DOCKER_VAL_FLAGS.has(f) && i < words.length) i++;
      }
      if (!wantShell && i < words.length && sub === 'run' && isPythonImage(words[i])) return true;
      i++; continue;
    }
    if (!wantShell && SHELL_RE.test(low)) {
      let hasC = false;
      while (i < words.length && /^[+-]./.test(stripQuotes(words[i]))) {
        const opt = stripQuotes(words[i++]), fl = /^[+-]([a-zA-Z]+)$/.exec(opt)?.[1] ?? '';
        if (opt === '--') break;
        if (opt.startsWith('-') && (fl.includes('c') || opt === '--command')) hasC = true;
        if (/[oO]$/.test(fl) || /^--(?:rcfile|init-file)$/.test(opt)) i++;
      }
      return hasC && words[i] ? scanShellSnippet(stripQuotes(words[i])) : false;
    }
    if (!wantShell && low === 'eval') {
      if (stripQuotes(words[i] ?? '') === '--') i++;
      return i < words.length ? scanShellSnippet(words.slice(i).map(stripQuotes).join(' ')) : false;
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
    if (low === 'timeout' && words[i] && /^[\d.]+(ns|us|µs|ms|s|m|h|d)?$/.test(stripQuotes(words[i]))) i++;
    if (!wantShell && low === 'concurrently') return words.slice(i).some((w) => scanShellSnippet(stripQuotes(w)));
  }
  return false;
}
function splitShellSegments(flat) {
  const segs = [], caseStack = [];
  let cur = '', sq = false, dq = false;
  const flush = (sep) => {
    const top = caseStack.at(-1), w = splitWords(cur);
    if (top?.inPat) {
      if (sep === ')') top.inPat = false;
      else if (w[0] === 'esac') caseStack.pop();
    } else if (w[0] === 'esac' && top) caseStack.pop();
    else {
      if (w[0] === 'case' && w.at(-1) !== 'esac') { const hasIn = w.includes('in'); caseStack.push({ inPat: hasIn && sep !== ')', waitIn: !hasIn }); }
      else if (top?.waitIn && w[0] === 'in') { top.waitIn = false; top.inPat = sep !== ')'; }
      else if (cur.trim()) segs.push(cur);
      if ((sep === ';;' || sep === ';&' || sep === ';;&') && caseStack.length) caseStack.at(-1).inPat = true;
    }
    cur = '';
  };
  for (let k = 0; k < flat.length; k++) {
    const c = flat[k];
    if (sq) { cur += c; if (c === "'") sq = false; continue; }
    if (dq) { cur += c; if (c === '\\' && k + 1 < flat.length) cur += flat[++k]; else if (c === '"') dq = false; continue; }
    if (c === "'") { sq = true; cur += c; } else if (c === '"') { dq = true; cur += c; }
    else if (c === '\\' && k + 1 < flat.length) cur += c + flat[++k];
    else if (c === ';' && flat[k + 1] === ';') { const s = flat[k + 2] === '&' ? ';;&' : ';;'; flush(s); k += s.length - 1; }
    else if (c === ';' && flat[k + 1] === '&') { flush(';&'); k++; }
    else if ((c === '&' && flat[k + 1] === '&') || (c === '|' && flat[k + 1] === '|')) { flush(c + c); k++; }
    else if (';|&\n()'.includes(c)) flush(c);
    else cur += c;
  }
  flush('');
  return segs;
}
export function scanShellSnippet(text) {
  let hit = false, flat = '', i = 0, sq = false, dq = false;
  while (i < text.length) {
    const c = text[i];
    if (sq) { flat += c; if (c === "'") sq = false; i++; continue; }
    if (dq && c === '\\' && i + 1 < text.length) { flat += c + text[i + 1]; i += 2; continue; }
    if (c === '$' && text[i + 1] === '(') { const [sub, end] = readBalanced(text, i, '$(', ')'); if (scanShellSnippet(sub)) hit = true; flat += ' '; i = end; continue; }
    if (c === '`') { const e = text.indexOf('`', i + 1); if (scanShellSnippet(text.slice(i + 1, e < 0 ? text.length : e))) hit = true; flat += ' '; i = e < 0 ? text.length : e + 1; continue; }
    if (c === '"') { dq = !dq; flat += c; i++; continue; }
    if (!dq && c === "'") { sq = true; flat += c; i++; continue; }
    if (!dq && c === '#' && (i === 0 || /[\s;|&(){}!;\n]/.test(text[i - 1]))) { while (i < text.length && text[i] !== '\n') i++; continue; }
    flat += c; i++;
  }
  return hit || splitShellSegments(flat).some((s) => segmentInvokesPython(s));
}
function extractHeredocs(text) {
  const out = [];
  let i = 0, sq = false, dq = false, segStart = 0;
  while (i < text.length) {
    const c = text[i];
    if (sq) { if (c === "'") sq = false; i++; continue; }
    if (dq) { if (c === '\\') { i += 2; continue; } if (c === '"') dq = false; i++; continue; }
    if (c === "'") { sq = true; i++; continue; } else if (c === '"') { dq = true; i++; continue; }
    if (c === '#' && (i === 0 || /[\s;|&(){}!;\n]/.test(text[i - 1]))) break;
    if (';|&\n()'.includes(c)) { segStart = i + 1; i++; continue; }
    if (c === '<' && text[i + 1] === '<' && text[i + 2] !== '<') {
      const m = /^<<(-?)\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))/.exec(text.slice(i));
      if (m) {
        const after = text.slice(i + m[0].length).split(/[;|&()\n]/, 1)[0];
        const exec = segmentInvokesPython(`${text.slice(segStart, i)} ${after}`, true);
        out.push({ delim: m[2] ?? m[3] ?? m[4], stripTabs: m[1] === '-', quoted: m[2] !== undefined || m[3] !== undefined, exec, body: [], bodyStart: 0 });
        i += m[0].length; continue;
      }
    }
    i++;
  }
  return out;
}
function scanSubstitutions(lines, startLine, push) {
  const body = lines.join('\n');
  for (let i = 0; i < body.length;) {
    const c = body[i];
    if (c === '\\') { i += 2; continue; }
    if (c === '$' && body[i + 1] === '(') {
      const [sub, end] = readBalanced(body, i, '$(', ')');
      if (scanShellSnippet(sub)) { const off = body.slice(0, i).split('\n').length - 1; push(startLine + off, lines[off] ?? sub); }
      i = end; continue;
    }
    if (c === '`') {
      const e = body.indexOf('`', i + 1), sub = body.slice(i + 1, e < 0 ? body.length : e);
      if (scanShellSnippet(sub)) { const off = body.slice(0, i).split('\n').length - 1; push(startLine + off, lines[off] ?? sub); }
      i = e < 0 ? body.length : e + 1; continue;
    }
    i++;
  }
}
function scanShellLines(rawLines, startLine, push) {
  const heredocs = []; let buf = '', bufStart = 0;
  const flushHd = (hd) => { if (hd.exec) scanShellLines(hd.body, hd.bodyStart, push); else if (!hd.quoted) scanSubstitutions(hd.body, hd.bodyStart, push); };
  for (let idx = 0; idx < rawLines.length; idx++) {
    const l = rawLines[idx], ln = startLine + idx;
    if (heredocs.length > 0) {
      const hd = heredocs[0];
      if ((hd.stripTabs ? l.replace(/^\t+/, '') : l) === hd.delim) { heredocs.shift(); flushHd(hd); continue; }
      if (hd.body.length === 0) hd.bodyStart = ln;
      hd.body.push(l); continue;
    }
    if (buf === '' && /^\s*(#|$)/.test(l)) continue;
    if (buf === '') bufStart = ln;
    if (/\\$/.test(l) && !/\\\\$/.test(l)) { buf += `${l.slice(0, -1)} `; continue; }
    const text = buf + l; buf = '';
    if (scanShellSnippet(text)) push(bufStart, text);
    for (const hd of extractHeredocs(text)) { hd.bodyStart = ln + 1; heredocs.push(hd); }
  }
  if (buf !== '' && scanShellSnippet(buf)) push(bufStart, buf);
  while (heredocs.length > 0) flushHd(heredocs.shift());
}
function joinContinuations(lines) {
  const out = []; let buf = '', start = 0;
  for (let i = 0; i < lines.length; i++) {
    if (buf === '') start = i + 1;
    const l = lines[i];
    if (/\\$/.test(l) && !/\\\\$/.test(l)) buf += `${l.slice(0, -1)} `;
    else { out.push({ text: buf + l, line: start }); buf = ''; }
  }
  if (buf !== '') out.push({ text: buf, line: start });
  return out;
}
function stripYamlComment(s) {
  let sq = false, dq = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (sq) { if (c === "'" && s[i + 1] === "'") i++; else if (c === "'") sq = false; }
    else if (dq) { if (c === '\\') i++; else if (c === '"') dq = false; }
    else if (c === "'") sq = true; else if (c === '"') dq = true;
    else if (c === '#' && (i === 0 || /\s/.test(s[i - 1]))) return s.slice(0, i).trimEnd();
  }
  return s;
}
function unquoteYaml(s) {
  const t = stripYamlComment(s.trim());
  if ((t.startsWith('"') || t.startsWith("'")) && t.length >= 2) {
    const q = t[0]; let i = 1, out = '';
    while (i < t.length) {
      const c = t[i];
      if (q === "'" && c === "'") { if (t[i + 1] === "'") { out += "'"; i += 2; continue; } return i === t.length - 1 ? out : t; }
      if (q === '"' && c === '\\' && i + 1 < t.length) { out += t[i + 1]; i += 2; continue; }
      if (q === '"' && c === '"') return i === t.length - 1 ? out : t;
      out += c; i++;
    }
  }
  return t;
}
function scanExecArray(arr, isArgs = false) {
  if (!Array.isArray(arr) || arr.length === 0) return false;
  if (segmentInvokesPython(arr.map((x) => JSON.stringify(String(x))).join(' '))) return true;
  if (isArgs) {
    const cIdx = arr.findIndex((x) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(String(x)));
    if (cIdx >= 0 && arr[cIdx + 1] !== undefined && scanShellSnippet(String(arr[cIdx + 1]))) return true;
  }
  return false;
}
function scanExecJson(text, isArgs = false) {
  const t = stripYamlComment(text.trim());
  try { return scanExecArray(JSON.parse(t), isArgs); } catch {}
  if (t.startsWith('[') && t.endsWith(']')) {
    const items = []; let cur = '', sq = false, dq = false;
    for (let i = 1; i < t.length - 1; i++) {
      const c = t[i];
      if (sq) { cur += c; if (c === "'" && t[i + 1] === "'") cur += t[++i]; else if (c === "'") sq = false; continue; }
      if (dq) { cur += c; if (c === '\\' && i + 1 < t.length - 1) cur += t[++i]; else if (c === '"') dq = false; continue; }
      if (c === "'") { sq = true; cur += c; } else if (c === '"') { dq = true; cur += c; }
      else if (c === ',') { if (cur.trim()) items.push(unquoteYaml(cur)); cur = ''; } else cur += c;
    }
    if (cur.trim()) items.push(unquoteYaml(cur));
    return scanExecArray(items, isArgs);
  }
  return scanShellSnippet(t);
}
function scanDockerfile(lines, push) {
  const args = new Map(), heredocs = [];
  const res = (s) => s.replace(/\$\{([A-Za-z_]\w*)(?::-([^}]*))?\}/g, (_, k, d) => args.get(k) ?? d ?? '').replace(/\$([A-Za-z_]\w*)/g, (_, k) => args.get(k) ?? '');
  let buf = '', bufStart = 0;
  for (let idx = 0; idx < lines.length; idx++) {
    const l = lines[idx], ln = idx + 1;
    if (heredocs.length > 0) {
      const hd = heredocs[0];
      if ((hd.stripTabs ? l.replace(/^\t+/, '') : l) === hd.delim) {
        heredocs.shift();
        if (hd.exec) { if (hd.body[0]?.startsWith('#!') && scanShellSnippet(hd.body[0].slice(2))) push(hd.bodyStart, hd.body[0]); scanShellLines(hd.body, hd.bodyStart, push); }
        continue;
      }
      if (hd.body.length === 0) hd.bodyStart = ln;
      hd.body.push(l); continue;
    }
    if (/^\s*(#|$)/.test(l)) continue;
    if (buf === '') bufStart = ln;
    if (/\\$/.test(l) && !/\\\\$/.test(l)) { buf += `${l.slice(0, -1)} `; continue; }
    const text = buf + l; buf = '';
    const am = /^\s*ARG\s+([A-Za-z_]\w*)(?:=(.*))?$/i.exec(text);
    if (am) { if (am[2] !== undefined) args.set(am[1], stripQuotes(res(am[2].trim()))); continue; }
    const fm = /^\s*FROM\s+(.*)$/i.exec(text);
    if (fm) { const img = splitWords(res(fm[1])).find((w) => !w.startsWith('-')); if (img && isPythonImage(img)) push(bufStart, text); continue; }
    const cm = /^\s*(?:ONBUILD\s+)?(RUN|CMD|ENTRYPOINT|COPY|ADD)\s+(.*)$/i.exec(text);
    if (!cm) continue;
    const op = cm[1].toUpperCase(), body = cm[2].replace(/^(?:--[a-z-]+=\S+\s+)+/i, '').trim();
    if (op === 'COPY' || op === 'ADD') { for (const hd of extractHeredocs(body)) { hd.exec = false; hd.quoted = true; heredocs.push(hd); } continue; }
    if (body.startsWith('[')) { if (scanExecJson(body)) push(bufStart, text); continue; }
    if (op === 'RUN' && /^<</.test(body)) {
      const hm = /^<<(-?)\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_]\w*))/.exec(body);
      if (hm) { const tail = body.slice(hm[0].length).trim(); heredocs.push({ delim: hm[2] ?? hm[3] ?? hm[4], stripTabs: hm[1] === '-', exec: !tail || segmentInvokesPython(tail, true), body: [], bodyStart: ln + 1 }); continue; }
    }
    if (scanShellSnippet(body)) push(bufStart, text);
    if (op === 'RUN') for (const hd of extractHeredocs(body)) { hd.bodyStart = ln + 1; heredocs.push(hd); }
  }
}
function scanYaml(rel, lines, push) {
  const isWf = rel.startsWith('.github/workflows/');
  const evalScalar = (k, v) => (k === 'image' ? isPythonImage(v) : k === 'uses' ? /python/i.test(v.split('@')[0]) : k === 'args' ? segmentInvokesPython(v) : scanShellSnippet(v));
  const scanBlock = (blk, baseLn, folded) => {
    const ind = Math.min(...blk.filter((b) => b.trim()).map((b) => b.search(/\S/))), ded = blk.map((b) => (Number.isFinite(ind) ? b.slice(ind) : b));
    if (!folded) return scanShellLines(ded, baseLn, push);
    for (let idx = 0, cur = '', start = baseLn; idx <= ded.length; idx++) {
      const t = ded[idx]?.trim() ?? '';
      if (!t) { if (cur && scanShellSnippet(cur)) push(start, cur); cur = ''; } else { if (!cur) start = baseLn + idx; cur += (cur ? ' ' : '') + t; }
    }
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i], m = !/^\s*#/.test(line) && line.match(/^(\s*(?:-\s+)?)(image|run|shell|uses|command|args|script|entrypoint)\s*:(.*)$/);
    if (!m) continue;
    const key = m[2], keyCol = line.indexOf(`${key}:`), inline = m[3].trim(), keyLn = i + 1;
    if (!isWf && !['image', 'command', 'entrypoint', 'args'].includes(key)) continue;
    const block = [];
    for (let j = i + 1; j < lines.length; j++) {
      const bl = lines[j]; if (!bl.trim()) { block.push(bl); continue; }
      const ind = bl.search(/\S/);
      if (ind < keyCol || (ind === keyCol && (!bl.trimStart().startsWith('-') || (inline !== '' && !inline.startsWith('#'))))) break;
      block.push(bl);
    }
    while (block.length && !block.at(-1).trim()) block.pop();
    if (/^[|>][-+]?\d*\s*(#.*)?$/.test(inline)) { scanBlock(block, keyLn + 1, inline.startsWith('>')); i += block.length; continue; }
    const cleanBlk = block.filter((b) => b.trim() && !/^\s*#/.test(b)).map((b) => stripYamlComment(b).trim()).join(' ');
    if (inline === '' || inline.startsWith('#')) {
      const fi = block.findIndex((b) => b.trim() && !/^\s*#/.test(b));
      if (fi < 0) continue;
      const ft = block[fi].trimStart(), items = [];
      if (ft.startsWith('-')) {
        for (let k = fi; k < block.length; k++) {
          const im = /^\s*-\s*(.*)$/.exec(block[k]); if (!im) continue;
          const rest = im[1].trim();
          if (/^[|>][-+]?\d*\s*(#.*)?$/.test(rest)) {
            const bi = block[k].search(/\S/), sub = [];
            while (k + 1 < block.length && (!block[k + 1].trim() || block[k + 1].search(/\S/) > bi)) sub.push(block[++k]);
            scanBlock(sub, keyLn + 2 + k - sub.length, rest.startsWith('>'));
          } else items.push(unquoteYaml(rest));
        }
        if (['command', 'entrypoint', 'args'].includes(key) ? scanExecArray(items, key === 'args') : items.some(scanShellSnippet)) push(keyLn + 1 + fi, items.join(' '));
      } else if (ft.startsWith('[')) { if (scanExecJson(cleanBlk, key === 'args')) push(keyLn + 1 + fi, cleanBlk); }
      else if (evalScalar(key, unquoteYaml(cleanBlk))) push(keyLn + 1 + fi, block[fi]);
      i += block.length; continue;
    }
    const first = stripYamlComment(inline);
    if (first.startsWith('[')) {
      const flow = first.endsWith(']') ? first : `${first} ${cleanBlk}`;
      if (scanExecJson(flow, key === 'args')) push(keyLn, line);
      if (!first.endsWith(']')) i += block.length;
    } else {
      if (evalScalar(key, unquoteYaml(`${inline} ${cleanBlk}`.trim()))) push(keyLn, line);
      i += block.length;
    }
  }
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
  if (/\.(?:sh|bash|zsh|ksh)$/i.test(rel) || shellShebang) { scanShellLines(lines, 1, push); return hits; }
  if (rel === 'Makefile' || rel.endsWith('.mk')) {
    for (const { text, line } of joinContinuations(lines)) {
      if (/^\s*#/.test(text)) continue;
      let hit = (/^\t/.test(text) && scanShellSnippet(text.replace(/^\t[@+-]*/, '')))
        || (/^[^:=\t]+:[^=]*;/.test(text) && scanShellSnippet(text.slice(text.indexOf(';') + 1)));
      if (!hit) for (const m of text.matchAll(/\$[({]shell\s/g)) {
        const [sub] = readBalanced(text, m.index + 1, m[0][1], m[0][1] === '(' ? ')' : '}');
        if (scanShellSnippet(sub.slice(5))) hit = true;
      }
      if (hit) push(line, text);
    }
    return hits;
  }
  if (/(?:^|\/)(?:dockerfile(?:\.[^/]+)?|[^/]+\.dockerfile)$/i.test(rel)) { scanDockerfile(lines, push); return hits; }
  if (/\.(?:yml|yaml)$/i.test(rel)) { scanYaml(rel, lines, push); return hits; }
  if (basename(rel) === 'package.json') {
    let pkg;
    try { pkg = JSON.parse(content); } catch { push(1, '<unparseable package.json>'); return hits; }
    if (pkg?.scripts && typeof pkg.scripts === 'object') {
      const sIdx = Math.max(0, lines.findIndex((l) => /"scripts"\s*:/.test(l)));
      for (const [k, v] of Object.entries(pkg.scripts)) {
        if (typeof v !== 'string' || !scanShellSnippet(v)) continue;
        const ln = lines.findIndex((l, idx) => idx >= sIdx && l.includes(`"${k}"`)) + 1 || 1;
        push(ln, v);
      }
    }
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
    const abs = join(ROOT, rel);
    let st, buf;
    try { st = lstatSync(abs); } catch { invHits.push({ file: rel, line: 1, text: '<unreadable file>' }); continue; }
    if (st.isSymbolicLink()) {
      let target = '';
      try { target = readlinkSync(abs); } catch {}
      if (isPythonCommandWord(rel) || (target && (isPythonPath(target) || isPythonCommandWord(target)))) {
        invHits.push({ file: rel, line: 1, text: `<symlink -> ${target}>` });
        continue;
      }
      try { buf = readFileSync(abs); } catch { continue; }
    } else {
      try { buf = readFileSync(abs); } catch { invHits.push({ file: rel, line: 1, text: '<unreadable file>' }); continue; }
    }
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
