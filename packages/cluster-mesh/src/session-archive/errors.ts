// Lot 1 errors. Exit code 30 = invalid configuration / authorization
// (DESIGN-r4-clean section 3.1); Lot 1 never reaches the other codes.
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
