import { spawn } from 'node:child_process';

/** Only the official ant CLI handles browser consent and renewable credentials. */
export interface AntProfile {
  directory: string;
  profile: string;
  workspaceId: string;
}

export class ClaudeConsoleError extends Error {
  constructor(readonly reason: 'ant' | 'login' | 'binding' | 'renew' | 'store') {
    super({
      ant: 'Cannot start ant. Install the official Anthropic CLI and add it to PATH.',
      login: 'Claude Console sign-in failed. Use a local browser and check the workspace.',
      binding: 'Claude Console account unavailable for the selected owner and workspace.',
      renew: 'Claude Console authorization failed. Sign in again.',
      store: 'Claude Console profile could not be saved. Check the keyring and its permissions.',
    }[reason]);
  }
}

export const runAnt = async (
  operation: 'login' | 'renew',
  { directory, profile, workspaceId }: AntProfile,
  signal?: AbortSignal,
): Promise<string> => {
  const login = operation === 'login';
  const args = login
    ? ['auth', 'login', '--workspace-id', workspaceId]
    : ['auth', 'print-credentials', '--access-token'];
  // Do not inherit API keys, active profiles, endpoints, proxies, or tracing.
  const env: Record<string, string> = { ANTHROPIC_CONFIG_DIR: directory };
  const allowed = ['HOME', 'PATH', 'SystemRoot', 'USERPROFILE', 'TMPDIR'];
  if (login) allowed.push('DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS');
  for (const key of allowed) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  if (signal?.aborted) throw new DOMException('Request aborted', 'AbortError');
  return new Promise<string>((resolve, reject) => {
    const child = spawn('ant', [...args, '--profile', profile], {
      env, cwd: directory, stdio: ['ignore', login ? 'ignore' : 'pipe', 'ignore'],
    });
    let failed = false;
    const stop = () => { failed = true; child.kill('SIGKILL'); };
    const timer = setTimeout(stop, login ? 5 * 60_000 : 30_000);
    signal?.addEventListener('abort', stop, { once: true });
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
    };
    let output = '';
    child.stdout?.on('data', (chunk) => {
      if (failed) return;
      if (output.length + chunk.length > 8192) return stop();
      output += chunk.toString('utf8');
    });
    child.stdout?.once('error', stop);
    child.once('error', () => {
      cleanup();
      reject(new ClaudeConsoleError('ant'));
    });
    child.once('close', (code) => {
      cleanup();
      if (signal?.aborted) return reject(new DOMException('Request aborted', 'AbortError'));
      const token = output.replace(/\r?\n$/, '');
      if (failed || code !== 0 || (!login && (!/^[\w.~+/-]+=*$/.test(token) || token.startsWith('sk-ant-api')))) {
        return reject(new ClaudeConsoleError(operation));
      }
      resolve(token);
    });
  });
};
