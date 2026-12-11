// `session-archive` CLI surface needed for registration in Lot 1
// (DESIGN-r4-clean sections 3 and 13): plan, register-legacy and status.
// Later-lot commands are refused explicitly; Lot 1 has no remote client.
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { SessionArchiveUsageError } from './errors.js';
import { listExistingArchives } from './ledger.js';
import { parseLegacyAdoptionManifest } from './manifest.js';
import { archiveReportFromRow, type RegisterReport } from './register-report.js';
import { planLegacyRegistration, registerLegacyArchives } from './register.js';

export interface SessionArchiveCliIo {
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/** Exit codes: 30 = invalid configuration/authorization, 40 = ledger/runtime. */
export const SESSION_ARCHIVE_EXIT_INVALID_CONFIGURATION = 30;
export const SESSION_ARCHIVE_EXIT_LEDGER_FAILURE = 40;

export const defaultSessionArchiveStateDir = (env: Readonly<Record<string, string | undefined>> = process.env): string =>
  env.SESSION_ARCHIVE_STATE_DIR ?? join(homedir(), '.local', 'state', 'sentropic', 'session-archive');

const LOT1_COMMANDS = 'available in Lot 1: plan, register-legacy, status';

const flagValue = (args: readonly string[], name: string): string | undefined => {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) throw new SessionArchiveUsageError(`${name} requires a value`);
  return value;
};

const printReport = (io: Required<Pick<SessionArchiveCliIo, 'stdout'>> & SessionArchiveCliIo, report: RegisterReport, json: boolean): void => {
  if (json) {
    io.stdout(`${JSON.stringify(report)}\n`);
    return;
  }
  for (const archive of report.archives) {
    io.stdout(`${archive.objectKey} ${archive.status} ${archive.archiveId} missing=${archive.missingFields.length} discrepancies=${archive.discrepancies.length}\n`);
  }
  io.stdout(`dryRun=${String(report.dryRun)} persisted=${String(report.persisted)} networkCalls=${report.networkCalls}\n`);
};

export const runSessionArchiveCli = async (argv: readonly string[], io: SessionArchiveCliIo = {}): Promise<number> => {
  const stdout = io.stdout ?? ((text: string) => { process.stdout.write(text); });
  const stderr = io.stderr ?? ((text: string) => { process.stderr.write(text); });
  const env = io.env ?? process.env;
  try {
    const args = argv[0] === 'session-archive' ? argv.slice(1) : argv;
    const [command, ...rest] = args;
    const json = rest.includes('--json');
    if (command === 'status') {
      const stateDir = flagValue(rest, '--state-dir') ?? defaultSessionArchiveStateDir(env);
      const archives = listExistingArchives(stateDir).map(archiveReportFromRow);
      if (json) stdout(`${JSON.stringify({ archives })}\n`);
      else for (const archive of archives) stdout(`${archive.objectKey} ${archive.status} ${archive.archiveId} deletionEligible=${String(archive.deletionEligible)}\n`);
      return 0;
    }
    if (command === 'plan' || command === 'register-legacy') {
      const stateDir = flagValue(rest, '--state-dir') ?? defaultSessionArchiveStateDir(env);
      const manifestPath = flagValue(rest, '--manifest');
      if (manifestPath === undefined) throw new SessionArchiveUsageError(`${command} requires --manifest FILE`);
      const retainedRoot = flagValue(rest, '--retained-root');
      const manifest = parseLegacyAdoptionManifest(await readFile(manifestPath, 'utf8'));
      if (command === 'plan' || !rest.includes('--execute')) {
        // A plan never writes, but it still knows where the ledger would live,
        // so a retained archive inside that directory is refused (MAJOR 12).
        printReport({ ...io, stdout }, await planLegacyRegistration({ manifest, retainedRoot, stateDir }), json);
        return 0;
      }
      printReport({ ...io, stdout }, await registerLegacyArchives({ manifest, retainedRoot, stateDir }), json);
      return 0;
    }
    stderr(`session-archive: command "${command ?? ''}" is not available in Lot 1 (${LOT1_COMMANDS})\n`);
    return SESSION_ARCHIVE_EXIT_INVALID_CONFIGURATION;
  } catch (error) {
    stderr(`session-archive: ${error instanceof Error ? error.message : String(error)}\n`);
    // A broken ledger is not a configuration mistake (MINOR 20).
    const exitCode = (error as { readonly exitCode?: unknown } | null)?.exitCode;
    return typeof exitCode === 'number' ? exitCode : SESSION_ARCHIVE_EXIT_LEDGER_FAILURE;
  }
};
