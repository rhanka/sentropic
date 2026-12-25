import { execFile, spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { findProgram } from '../../local/module-process.js';
import { TEXTS } from '../terminal/texts.js';

export type Env = Readonly<Record<string, string | undefined>>;

/** A cause written for the owner. */
export class ModelProblem extends Error {}

export interface InstalledH2a {
  readonly command: string;
  /** The gateway program that `h2a llm-mesh start` runs. */
  readonly gatewayHost: string;
}

/** The h2a of the PATH, the one the other CLIs use. */
export function findInstalledH2a(env: Env): InstalledH2a {
  const command = findProgram('h2a', env.PATH);
  if (!command) throw new ModelProblem(TEXTS.h2aMissing);
  const root = dirname(dirname(realpathSync(command)));
  const host = join('h2a-runtime', 'dist', 'gateway-host', 'host.js');
  const gatewayHost = [join(root, 'node_modules', '@sentropic', host), join(dirname(root), host)].find(existsSync);
  if (!gatewayHost) throw new ModelProblem(TEXTS.h2aWithoutGateway);
  return { command, gatewayHost };
}

/** What another agent or session put there would give its identity to our child programs. */
const FOREIGN = /^(H2A_|CLAUDE|CODEX_|GEMINI_CLI|REMOTE_|SESSION_ID$|SESSION_WORKSPACE_ID$)/;
const OURS = /^H2A_(LLM_MESH_|NO_BROWSER$)/;
export const ownEnvironment = (env: Env): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(env).filter(([name]) => !FOREIGN.test(name) || OURS.test(name)));

/** Public facts of one account. Its name and its identifier are left out. */
export interface Account {
  /** Provider identifier from the account list. See SEATS for those stp can enrol. */
  readonly seat: string;
  readonly status: string;
  readonly createdAt: string;
}

const LIST_LIMIT_MS = 15_000;

/** `h2a llm-mesh account list --json`: public records only, no secret. */
export function listAccounts(env: Env): Promise<readonly Account[]> {
  const { command } = findInstalledH2a(env);
  return new Promise((resolve, reject) => {
    execFile(command, ['llm-mesh', 'account', 'list', '--json'],
      { env: ownEnvironment(env), timeout: LIST_LIMIT_MS, maxBuffer: 1024 * 1024 }, (error, stdout) => {
        try {
          if (error) throw error;
          const list = JSON.parse(stdout) as Record<string, unknown>[];
          resolve(list.map((entry) => ({ seat: String(entry.providerId), status: String(entry.status), createdAt: String(entry.createdAt) })));
        } catch { reject(new ModelProblem(TEXTS.accountsUnreadable)); }
      });
  });
}

/**
 * `h2a llm-mesh account enroll <seat>`, on the terminal of the owner. h2a shows the address and the code, asks what it
 * needs and stores the account. Nothing of it passes through stp. True when h2a says that it worked.
 */
export function enrolSeat(seat: string, env: Env): Promise<boolean> {
  const { command } = findInstalledH2a(env);
  return new Promise((resolve) => {
    // Ctrl-C reaches both programs: it must end the enrolment, not stp.
    const ignore = (): void => {};
    process.on('SIGINT', ignore);
    const settle = (worked: boolean): void => { process.off('SIGINT', ignore); resolve(worked); };
    const child = spawn(command, ['llm-mesh', 'account', 'enroll', seat], { env: ownEnvironment(env), stdio: 'inherit' });
    child.once('error', () => settle(false));
    child.once('exit', (code) => settle(code === 0));
  });
}
