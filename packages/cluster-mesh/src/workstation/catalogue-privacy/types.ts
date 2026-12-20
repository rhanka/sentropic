import type { TrunkCatalogueSourceRow } from '../../trunk/catalogue.js';

export interface ShareTriple {
  readonly sid: string;
  readonly hostGeneration: string;
  readonly incarnation: string;
}

export interface ShareAllowlistEntry extends ShareTriple {
  readonly optedInAt: string;
  /** Fresh 128-bit base64url revision minted on every opt-in. */
  readonly shareRevision: string;
  /** Optional verified Sentropic workspace ID (never local `ws:` prefix). */
  readonly workspaceId?: string;
}

export interface ExclusionEntry {
  readonly sid: string;
  readonly excludedAt: string;
  readonly reason?: string;
}

export type ServingStateMode = 'stopped' | 'serving' | 'paused-revoked' | 'paused-offline';

export interface ServingState {
  readonly mode: ServingStateMode;
  readonly updatedAt: string;
  readonly reason?: string;
}

export interface LocalCatalogueCandidate {
  readonly sid: string;
  readonly hostGeneration: string;
  readonly incarnation: string;
  readonly name: string;
  readonly workspaceLabel: string;
  readonly cliHost: string;
  readonly workStatus: string;
  readonly terminalHost: string;
  readonly startedAt: string;
  readonly instanceId?: string;
  readonly instanceStatus?: 'live' | 'revoked';
  readonly lastHeartbeat?: string;
  readonly operable?: boolean;
  readonly workspaceId?: string;
  /** Local-only fields stripped before emitting onto the trunk wire. */
  readonly localWorkspaceRoot?: string;
  readonly localRepoPath?: string;
}

export interface PrivacyFilterInput {
  readonly candidates: readonly LocalCatalogueCandidate[];
  readonly allowlist: readonly ShareAllowlistEntry[];
  readonly exclusions: readonly ExclusionEntry[];
  readonly servingState: ServingState;
}

export interface PrivacyFilterResult {
  readonly wireRows: TrunkCatalogueSourceRow[];
  readonly suppressedUnshared: number;
  readonly suppressedExcluded: number;
  readonly suppressedNotServing: number;
}
