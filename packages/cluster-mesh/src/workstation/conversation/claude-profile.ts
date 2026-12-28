import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, readdir, readlink, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { claudeNames, type ClaudeName } from '../../trunk/claude-change.js';
import { fields } from './claude-record.js';
import { ClaudeMetadataUnreadable, findClaudeSession, readClaudeMetadata, sameClaudeSource,
  type ClaudeSession, type ClaudeSessionOptions } from './claude-session.js';

const testedExecutable = 'b4867406bbf4053e627d466a46dde08b509962e4f0cd240deefc08ed440617d5';
const directOrigin = 'https://api.anthropic.com';
const variants: Record<ClaudeName, string> = {
  'Opus 5.6': 'claude-opus-5-6',
  'Fable 5.2': 'claude-fable-5-2',
  'Sonnet 5.6': 'claude-sonnet-5-6',
  'Haiku 5.5': 'claude-haiku-5-5',
};
const missing = (error: unknown) => ['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '');
const ownerMode = (info: { uid: number; mode: number }) => info.uid === 0 && (info.mode & 0o022) === 0;

async function settings(path: string, maxBytes = 64 * 1024) {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > maxBytes) throw new Error('settings');
    const value: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('settings');
    return fields(value);
  } catch (error) { if (!missing(error)) throw error; }
}

function processEnv(raw: string) {
  const entries = new Map<string, string>();
  for (const entry of raw.split('\0').filter(Boolean)) {
    const split = entry.indexOf('=');
    const key = entry.slice(0, split);
    if (split < 1 || entries.has(key)) throw new Error('process environment');
    entries.set(key, entry.slice(split + 1));
  }
  return entries;
}

const redirect = /^(?:ANTHROPIC_|CLAUDE_CODE_(?:USE_|OAUTH|API_|PROXY|SKIP_|CUSTOM_)|(?:https?|all|no)_proxy$|NODE_(?:EXTRA_CA_CERTS|TLS_REJECT_UNAUTHORIZED|OPTIONS)$|SSL_CERT_(?:FILE|DIR)$)/i;
function directEnv(env: Iterable<[string, unknown]>, process: boolean): boolean {
  for (const [key, value] of env) {
    if (!redirect.test(key)) continue;
    if (key === 'ANTHROPIC_BASE_URL' && value === directOrigin) continue;
    if (process && key === 'ANTHROPIC_API_KEY' && typeof value === 'string' && value.length > 0) continue;
    return false;
  }
  return true;
}

export async function resolveDirect(session: ClaudeSession, env: Map<string, string>, args: string[],
  managed = '/etc/claude-code') {
  // Alternate settings sources and launch overrides need their own qualified profile.
  if (!directEnv(env, true) || args.slice(1).some(arg => arg.startsWith('-') &&
      !['--dangerously-skip-permissions', '--resume', '--continue', '--remote-control'].includes(arg))) return null;
  const home = env.get('HOME');
  const key = env.get('ANTHROPIC_API_KEY');
  if (!home || !isAbsolute(home)) return null;
  const config = env.get('CLAUDE_CONFIG_DIR') ?? join(home, '.claude');
  if (!isAbsolute(config)) return null;
  const { oauthAccount: oauth, customApiKeyResponses } = await settings(
    env.has('CLAUDE_CONFIG_DIR') ? join(config, '.claude.json') : join(home, '.claude.json'), 4 * 1024 * 1024) ?? {};
  const stamp = createHash('sha256');
  if (oauth !== undefined) {
    if (key || !oauth || typeof oauth !== 'object' || Array.isArray(oauth)) return null;
    stamp.update('subscription\0' + JSON.stringify(oauth));
  } else {
    if (!key) return null;
    const approval = fields(customApiKeyResponses);
    const suffix = key.slice(-20);
    if (!Array.isArray(approval.approved) || !approval.approved.includes(suffix) ||
        !Array.isArray(approval.rejected) || approval.rejected.includes(suffix)) return null;
    stamp.update('api-key\0' + key);
  }
  const managedDir = join(managed, 'managed-settings.d');
  for (const path of [managed, managedDir]) {
    const info = await lstat(path).catch(error => { if (missing(error)) return null; throw error; });
    if (info && (!info.isDirectory() || !ownerMode(info))) return null;
  }
  const fragments = await readdir(managedDir).catch(error => { if (missing(error)) return []; throw error; });
  if (fragments.length > 32) return null;
  const policyFiles = new Set([join(managed, 'managed-settings.json'),
    ...fragments.filter(name => name.endsWith('.json')).sort().map(name => join(managedDir, name))]);
  const files = [...policyFiles, join(config, 'settings.json'), join(config, 'remote-managed-settings.json')];
  for (let dir = session.cwd;; dir = dirname(dir)) {
    files.push(join(dir, '.claude', 'settings.json'), join(dir, '.claude', 'settings.local.json'));
    if (dirname(dir) === dir) break;
  }
  let allowed = [...claudeNames];
  for (const file of files) {
    const value = await settings(file);
    if (!value) continue;
    if (policyFiles.has(file)) {
      const policyFile = await lstat(file);
      if (!policyFile.isFile() || !ownerMode(policyFile)) return null;
    }
    if (Object.keys(value).some(name => /^(?:apiKeyHelper|forceLoginMethod|forceLoginOrgUUID|awsAuthRefresh|awsCredentialExport|otelHeadersHelper|proxy|modelAliases|modelOverrides)$/i.test(name))) return null;
    if (value.env !== undefined && (!value.env || typeof value.env !== 'object' || Array.isArray(value.env) ||
        !directEnv(Object.entries(value.env), false))) return null;
    if (value.availableModels !== undefined) {
      if (!Array.isArray(value.availableModels) ||
          !value.availableModels.every(item => typeof item === 'string' && item.length > 0)) return null;
      const policy = value.availableModels;
      allowed = allowed.filter(name => policy.includes(variants[name]));
      stamp.update(JSON.stringify(policy));
    }
  }
  return { stamp: stamp.digest('hex'), allowed };
}

async function readDirectProcess(source: ClaudeSession, path: string) {
  const [env, args] = await Promise.all([
    readFile(join(path, 'environ'), 'utf8'), readFile(join(path, 'cmdline'), 'utf8'),
  ]);
  return resolveDirect(source, processEnv(env), args.split('\0').filter(Boolean));
}

async function processState(proc: string, pid: number) {
  const path = join(proc, String(pid));
  const raw = await readFile(join(path, 'stat'), 'utf8');
  const parts = raw.slice(raw.lastIndexOf(')') + 2).split(' ');
  return { path, name: raw.slice(raw.indexOf('(') + 1, raw.lastIndexOf(')')),
    state: parts[0], parent: Number(parts[1]), group: Number(parts[2]), tty: Number(parts[4]), foreground: Number(parts[5]), start: parts[19] };
}

async function canReadTerminal(path: string, tty: number, waitingLauncher: boolean) {
  const descriptors = join(path, 'fd');
  const entries = await readdir(descriptors).catch(error => { if (missing(error)) return []; throw error; });
  for (const fd of entries) {
    const device = await stat(join(descriptors, fd)).catch(error => { if (missing(error)) return null; throw error; });
    // /dev/tty is an alias for this process's controlling terminal.
    if (!device?.isCharacterDevice() || (device.rdev !== (tty >>> 0) && device.rdev !== 0x500)) continue;
    const info = await readFile(join(path, 'fdinfo', fd), 'utf8')
      .catch(error => { if (missing(error)) return null; throw error; });
    if (info === null) continue;
    const flags = /^flags:\s*([0-7]+)$/m.exec(info);
    // A write-only descriptor cannot take picker input. Unknown flags are unsafe.
    const access = flags ? Number.parseInt(flags[1]!, 8) & 3 : -1;
    // The sleeping native launcher only waits on its direct child. All other readers compete.
    if (access !== 1 && !(waitingLauncher && /^[012]$/.test(fd) && (access === 0 || access === 2))) return true;
  }
  return false;
}

type Evidence = Awaited<ReturnType<typeof resolveDirect>>;
export async function qualify(pid: number, rootStart: string, source: ClaudeSession, options: ClaudeSessionOptions,
  prior?: NonNullable<Evidence>): Promise<NonNullable<Evidence> | 'version' | 'layout' | 'route' | 'stale'> {
  const proc = options.proc ?? '/proc';
  try {
    if (!source.transcript?.birthtimeNs || !process.getuid) return 'stale';
    const current = await findClaudeSession(pid, options, source);
    if (!current || !sameClaudeSource(source, current)) return 'stale';
    const [root, claude] = await Promise.all([processState(proc, pid), processState(proc, source.pid)]);
    if (root.start !== rootStart || claude.start !== source.procStart ||
        root.tty === 0 || root.tty !== claude.tty || claude.group <= 0 ||
        root.foreground !== claude.group || claude.foreground !== claude.group) return 'layout';
    const exe = join(claude.path, 'exe');
    const info = await stat(exe, { bigint: true });
    const config = dirname(dirname(source.transcript.path));
    const sessions = join(dirname(config), 'sessions');
    const entries = new Set(await readdir(sessions));
    let liveSessions = 0;
    for (const name of await readdir(proc)) {
      if (!/^\d+$/.test(name) || Number(name) === source.pid) continue;
      const other = await processState(proc, Number(name)).catch(error => { if (!missing(error)) throw error; return null; });
      if (!other) continue;
      const entry = name + '.json';
      if (entries.has(entry)) {
        if (++liveSessions > 256) return 'layout';
        const record = await readClaudeMetadata(join(sessions, entry));
        if (record?.sessionId === source.sessionId && record?.procStart === other.start) return 'layout';
      }
      if (other.tty !== claude.tty) continue;
      const waitingLauncher = other.group === claude.group && Number(name) === claude.parent && other.name === 'bash' && other.state === 'S' &&
        (await readFile(join(other.path, 'wchan'), 'utf8').catch(error => {
          if (missing(error)) return '';
          throw error;
        })).trim() === 'do_wait';
      if (other.group === claude.group && await canReadTerminal(other.path, claude.tty, waitingLauncher)) return 'layout';
      const otherExe = await stat(join(other.path, 'exe'), { bigint: true }).catch(error => {
        if (missing(error)) return null;
        throw error;
      });
      if (otherExe?.dev === info.dev && otherExe.ino === info.ino) return 'layout';
    }
    const identity = [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
    if (!prior || executableIdentities.get(prior) !== identity) {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(exe)) hash.update(chunk);
      if (hash.digest('hex') !== testedExecutable) return 'version';
    }
    const evidence = await readDirectProcess(source, claude.path).catch(() => null);
    if (!evidence || prior && evidence.stamp !== prior.stamp) return 'route';
    const after = await stat(exe, { bigint: true });
    if ([after.dev, after.ino, after.size, after.mtimeNs, after.ctimeNs].join(':') !== identity ||
        (await processState(proc, source.pid)).start !== claude.start || (await processState(proc, pid)).start !== root.start ||
        (await stat(claude.path)).uid !== process.getuid() ||
        await readlink(join(claude.path, 'cwd')) !== source.cwd) return 'stale';
    executableIdentities.set(evidence, identity);
    return evidence;
  } catch (error) {
    if (error instanceof ClaudeMetadataUnreadable) throw error;
    return 'layout';
  }
}
const executableIdentities = new WeakMap<NonNullable<Evidence>, string>();
