// Lot 1 errors. Exit code 30 = invalid configuration / authorization
// (DESIGN-r4-clean section 3.1); ledger and runtime failures get their own
// code so an operator never reads a broken ledger as a bad manifest.
export class SessionArchiveManifestError extends Error {
  readonly exitCode = 30;
  constructor(message: string) {
    super(`Invalid legacy adoption manifest: ${message}`);
    this.name = 'SessionArchiveManifestError';
  }
}

export class SessionArchiveConflictError extends Error {
  readonly exitCode = 30;
  constructor(message: string) {
    super(`Conflicting legacy receipt: ${message}`);
    this.name = 'SessionArchiveConflictError';
  }
}

/** Command-line misuse (missing flag, missing value): an operator mistake,
 * never a ledger failure, so it must not report exit code 40 (MINOR 20). */
export class SessionArchiveUsageError extends Error {
  readonly exitCode = 30;
  constructor(message: string) {
    super(message);
    this.name = 'SessionArchiveUsageError';
  }
}

/** Ledger, key or filesystem failure: never a user-supplied manifest defect. */
export class SessionArchiveLedgerError extends Error {
  readonly exitCode = 40;
  constructor(message: string) {
    super(`Session archive ledger failure: ${message}`);
    this.name = 'SessionArchiveLedgerError';
  }
}
