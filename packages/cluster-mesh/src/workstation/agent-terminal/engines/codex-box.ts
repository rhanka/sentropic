import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
import { findProgram } from '../../local/module-process.js';
import { inside } from '../hands/folder.js';

export const bwrap: string = '/usr/bin/bwrap';
export const unavailable = 'Codex is unavailable because its private bubblewrap sandbox could not start.';
export const home = '/home/stp', work = '/work';

// The npm launcher needs Node and its package tree. Bind just the static Linux executable it selects.
export function executable(env: NodeJS.ProcessEnv, folder: string) {
  const paths = env.PATH?.split(delimiter).filter(dir => !dir.split('/').includes('.codex'));
  const found = findProgram('codex', paths?.join(delimiter));
  if (!found) return;
  let file = realpathSync(found);
  if (inside(folder, file) !== null) return;
  if (basename(file) === 'codex.js') {
    const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
    file = realpathSync(join(dirname(file), '..', 'node_modules/@openai', 'codex-linux-' + process.arch,
      'vendor', arch + '-unknown-linux-musl/bin/codex'));
  }
  if (!file.split('/').includes('.codex') && inside(folder, file) === null && lstatSync(file).isFile()) return file;
}

export function privateHome(env: NodeJS.ProcessEnv, folder: string) {
  const base = env.XDG_STATE_HOME && isAbsolute(env.XDG_STATE_HOME) ? env.XDG_STATE_HOME : join(env.HOME || homedir(), '.local/state');
  const path = join(base, 'sentropic/stp/codex');
  // A link to another home, or state inside the checkout, would give the child access to it.
  if (!isAbsolute(path) || /[\p{C}\p{Zl}\p{Zp}]/u.test(path) || path.split('/').includes('.codex')
    || inside(folder, path) !== null || inside(path, folder) !== null) throw new Error();
  let dir = '/';
  for (const part of join(path, 'tmp').split('/').filter(Boolean)) {
    dir = join(dir, part);
    if (!lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { mode: 0o700 });
    const stat = lstatSync(dir);
    if (!stat.isDirectory()) throw new Error();
    // A writable parent would let another user replace the private directory itself.
    if (inside(base, dir) !== null && (stat.uid !== process.getuid?.() || (stat.mode & 0o022))) throw new Error();
    if (inside(join(base, 'sentropic/stp'), dir) !== null && (stat.mode & 0o777) !== 0o700) throw new Error();
  }
  return path;
}

// Start with an empty root. No host shell, user configuration, runtime sockets or inherited environment.
// The static binary needs no shared libraries. Name resolution and HTTPS still use the host network.
export function box(file: string, state: string) {
  return ['--unshare-user', '--disable-userns', '--unshare-pid', '--unshare-ipc', '--unshare-uts',
    '--die-with-parent', '--new-session', '--cap-drop', 'ALL', '--clearenv', '--proc', '/proc', '--dev', '/dev',
    '--dir', '/tmp', '--dir', work, '--chdir', work, '--ro-bind', file, '/bin/codex',
    ...['/etc/hosts', '/etc/resolv.conf', '/etc/nsswitch.conf', '/etc/ssl/certs/ca-certificates.crt']
      .flatMap(path => ['--ro-bind', path, path]),
    '--bind', state, home, '--remount-ro', '/', '--setenv', 'HOME', home, '--setenv', 'CODEX_HOME', home,
    '--setenv', 'TMPDIR', home + '/tmp', '--setenv', 'PATH', '/bin', '--', '/bin/codex'];
}

const quote = (arg: string) => /^[\w./=-]+$/.test(arg) ? arg : "'" + arg.replaceAll("'", "'\\''") + "'";
const credentials = ['-c', 'cli_auth_credentials_store="file"'];
export const login = (args: string[]) => ['env', '-i', bwrap, ...args, ...credentials, 'login', '--device-auth'].map(quote).join(' ');

export const disabled = ['shell_tool', 'shell_snapshot', 'unified_exec', 'unified_exec_tty', 'sleep_tool', 'code_mode',
  'code_mode_host', 'js_repl', 'apply_patch_freeform', 'view_image', 'image_generation', 'standalone_web_search',
  'web_search_cached', 'web_search_request', 'apps', 'plugins', 'remote_plugin',
  'hooks', 'memories', 'multi_agent', 'multi_agent_v2', 'browser_use', 'computer_use', 'skill_mcp_dependency_install',
  'goals', 'guardian_approval', 'daemon_auto_start', 'in_app_browser', 'in_app_local_automation', 'browser_use_external',
  'browser_use_full_cdp_access', 'daemon_updates', 'tool_suggest', 'worktrees', 'mcp_connection_sharing'];

export const server = ['app-server', '--stdio', '--strict-config', ...credentials, '-c', 'web_search="disabled"',
  '-c', 'mcp_servers={}', '-c', 'plugins={}', '-c', 'memories.use_memories=false', '-c', 'memories.generate_memories=false',
  '--enable', 'skip_host_skill_discovery', ...disabled.flatMap(feature => ['--disable', feature])];
