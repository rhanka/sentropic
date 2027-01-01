export interface LocalCliDeps {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly uid: number;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  /** Runs `cluster-mesh memory ...`. */
  readonly memory: (argv: readonly string[], deps: LocalCliDeps) => Promise<number>;
  /** Runs `cluster-mesh pages follow ...`. */
  readonly pagesFollow: (argv: readonly string[], deps: LocalCliDeps) => Promise<number>;
  readonly accounts?: (argv: readonly string[], deps: LocalCliDeps) => Promise<number>;
  /** Ends `serve`. */
  readonly stop: () => AbortSignal;
  /** Runs `systemctl --user ...`. */
  readonly systemctl?: (args: readonly string[]) => Promise<number>;
}

/** What the service commands need of the CLI deps. */
export type LocalServiceDeps = Pick<LocalCliDeps, 'env' | 'uid' | 'out' | 'err' | 'stop' | 'systemctl'>;

const [DONE, FAILED, USAGE, ALREADY_RUNNING] = [0, 1, 2, 3];
export { DONE, FAILED, USAGE, ALREADY_RUNNING };
export const USAGE_TEXT = `Usage: cluster-mesh <command>
  serve                              run the local service, sentropic-mesh
  status [remote] [--json]           show the service and its modules, or sentropic-remote
  doctor                             check the folders, the service and its modules
  enable|disable|restart <module>    module: memory or messaging
  disable|restart remote             enable from a paired terminal with h2a remote autostart --confirm autostart
  remote run                         run the Remote service, sentropic-remote
  remote stop                        stop it and keep the shares for its next start
  remote uninstall                   end every share, then remove the unit file
  memory <command>                   commands of the memory module
  portfolio <command>                portfolios, repositories and roles shown on your Remote pages
  accounts [--json]                  show subscription account usage
  pages follow --site <origin> --page <artifactId> --as <instance> [--once] [--root <folder>]`;

/** SIGHUP too: a closed terminal must end the service cleanly, and never its sessions. */
export function stopOnSignal(): AbortSignal {
  const controller = new AbortController();
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(signal, () => controller.abort());
  return controller.signal;
}

/** The defaults a local command starts from. */
export function defaultLocalServiceDeps(): LocalServiceDeps {
  return {
    env: process.env, uid: process.getuid?.() ?? -1, stop: stopOnSignal,
    out: (line) => { process.stdout.write(`${line}\n`); }, err: (line) => { process.stderr.write(`${line}\n`); },
  };
}

/** Every error of this folder has a stable code. A message is never printed: it may quote private data. */
export function codeOf(error: unknown): string {
  const code = (error as { readonly code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'internal-error';
}

/** What the owner must repair is said in words too. */
const REPAIRS: Readonly<Record<string, string>> = {
  'local-machine-id-missing': '/etc/machine-id is absent, empty or not valid',
  'service-lock-not-recovered': 'nothing proves whether the holder of service.lock still runs: check that no other '
    + '`cluster-mesh serve` runs, then delete service.lock in the state folder, by default ~/.local/state/sentropic/mesh '
    + '(sentropic/remote for the Remote service)',
  'remote-stop-unconfirmed': 'Remote may still run. Try `h2a remote down`. For a legacy address without a lock, run `h2a remote kill`',
};
export function explain(error: unknown, module?: string): string {
  const code = codeOf(error);
  if (code === 'module-unknown') {
    return `${code} (${module === 'remote' ? 'sentropic-mesh does not run Remote: the sentropic-remote service does'
      : 'sentropic-remote runs Remote only: the sentropic-mesh service runs memory and messaging'})`;
  }
  return REPAIRS[code] ? `${code} (${REPAIRS[code]})` : code;
}
