export type HeadlessEngineProfile = 'agy' | 'vibe' | 'stp';
type FixedModelProfile = Exclude<HeadlessEngineProfile, 'stp'>;
export type HeadlessLaneRole = 'build' | 'review' | 'challenge';
export type LaneEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** B5: headless lanes run in a child slice so conductors in h2a-agents.slice stay allowed. */
export const LANE_SLICE = 'h2a-agents-lanes.slice';
export const CONDUCTOR_SLICE = 'h2a-agents.slice';
export const LANE_EXIT_REFUSED = 75;
export const LANE_RECEIPT_SCHEMA = 'sentropic.lane-receipt.v2';
export const LANE_OWNERSHIP_SCHEMA = 'h2a.lane-ownership.v1';

export type LaneErrorCode =
  | 'lane-job-conflict' | 'lane-job-invalid'
  | 'lane-nested-caller-forbidden' | 'lane-worktree-invalid' | 'lane-worktree-occupied'
  | 'lane-model-not-allowed' | 'lane-model-mismatch' | 'lane-cage-unavailable'
  | 'lane-runtime-unsupported-node' | 'lane-docker-not-approved' | 'lane-admission-disk'
  | 'lane-admission-docker' | 'lane-admission-lanes' | 'lane-quota-blocked'
  | 'lane-gate-timeout' | 'lane-stalled' | 'lane-stopped' | 'lane-oom-killed' | 'lane-supervisor-died'
  | 'lane-commit-audit-failed' | 'lane-git-ref-tampered' | 'agy-completed-with-denials'
  | 'agy-auth-required' | 'agy-account-banned' | 'cli-process-failed';

export type LaneState = 'started' | 'queued' | 'running' | 'done' | 'failed' | 'stalled' | 'stopped';
export const isTerminalLane = (state: LaneState) => ['done', 'failed', 'stalled', 'stopped'].includes(state);

export interface HeadlessHarnessPatch {
  readonly prompt: string;
  readonly extraRoSkillDirs?: ReadonlyArray<{ readonly hostPath: string; readonly cageHomeRelDst: string }>;
  readonly agyTrustedWorkspace?: string;
  readonly envFile?: string;
}

export interface HeadlessLaneRequest {
  readonly laneName: string; readonly conductor: string; readonly callerPid?: number;
  readonly profile: HeadlessEngineProfile; readonly role: HeadlessLaneRole;
  readonly worktree: string; readonly authorizedRepoRoot: string;
  readonly model?: string; readonly effort?: LaneEffort;
  readonly idleTimeoutMs?: number; readonly maxDurationMs?: number;
  /** Required for stp. The lane name is its stable job ID. */
  readonly maxTurns?: number; readonly maxTokens?: number;
  readonly allowDocker?: boolean; readonly composeProjects?: readonly string[];
  readonly mirrorDir?: string; readonly foreground?: boolean;
  readonly harness: HeadlessHarnessPatch;
}

export interface HeadlessLaneReceipt {
  readonly schema: typeof LANE_RECEIPT_SCHEMA;
  readonly runId: string; readonly laneName: string; readonly conductor: string;
  readonly profile: HeadlessEngineProfile; readonly state: LaneState;
  readonly code?: LaneErrorCode; readonly reason?: string; readonly retrySafe: false;
  readonly requestedModel: string; readonly effectiveModel: string;
  readonly jobId?: string; readonly turns?: number; readonly tokens?: number;
  readonly conflictRunId?: string;
  readonly scopeUnit?: string; readonly supervisorUnit?: string;
  readonly gateWaitMs: number; readonly runDurationMs: number; readonly denials: number;
  readonly auditedCommits: readonly string[]; readonly laneRef?: string;
  readonly allowDocker: boolean; readonly dockerApproval?: string;
  readonly networkMode: 'shared-loopback-deferred-m1' | 'none'; readonly nodeVersion: string;
  readonly logs: { readonly stdout: string; readonly stderr: string };
  readonly resultPath: string;
}

export interface LaneOwnershipManifest {
  readonly requestedModel?: string;
  readonly schema: typeof LANE_OWNERSHIP_SCHEMA;
  readonly runId: string; readonly laneName: string; readonly conductor: string;
  readonly profile: HeadlessEngineProfile; readonly worktree: string; readonly authorizedRepoRoot: string;
  readonly slice: typeof LANE_SLICE; readonly scopeUnit?: string; readonly supervisorUnit?: string;
  readonly supervisorPid: number; readonly state: LaneState;
  readonly allowDocker: boolean; readonly dockerApproval?: string;
  readonly composeProjects: readonly string[]; readonly runTmp: string;
  readonly resultPath: string; readonly doneFile: string;
  readonly startedAt: string; readonly finishedAt?: string;
}

export interface WorkstationPolicy {
  readonly defaultModels: Readonly<Record<FixedModelProfile, string>>;
  readonly allowedModels: Readonly<Record<FixedModelProfile, readonly string[]>>;
  readonly gateSlots: Readonly<Record<HeadlessEngineProfile, number>>;
  readonly postGateSpacingMs: Readonly<Record<HeadlessEngineProfile, number>>;
  readonly maxTotalLanes: number; readonly maxConductorLanes: number; readonly maxDockerStacks: number;
  readonly minDiskBuildGiB: number; readonly minDiskReviewGiB: number;
  readonly memAvailableFloorGiB: number; readonly psiSomeAvg10Max: number;
  readonly ownerName?: string; readonly ownerEmail?: string;
  readonly dockerApprovedRepos: readonly string[]; readonly dlpMasks: readonly string[];
  readonly homeAllowlist: readonly string[]; readonly stateDir?: string;
}

export interface PipeInspectionResult {
  readonly observedModel?: string; readonly denialsDelta?: number;
  readonly fatalCode?: 'agy-auth-required' | 'agy-account-banned'; readonly quotaBlockReason?: string;
}

export interface LockedInvocationContext {
  readonly runId: string; readonly laneName: string; readonly worktree: string;
  readonly runTmp: string; readonly home: string; readonly promptFile: string;
  readonly promptText: string; readonly model: string; readonly effort?: LaneEffort;
  readonly maxDurationMs: number; readonly hostEnv: Readonly<Record<string, string | undefined>>;
}

export interface CompiledInvocation {
  readonly binary: string; readonly fixedSafetyArgs: readonly string[];
  readonly stdinPayload?: string; readonly envAdditions: Readonly<Record<string, string>>;
  readonly copyInStateHomeRel: readonly string[]; readonly ephemeralCacheHomeRel: readonly string[];
  readonly roHomeFiles: ReadonlyArray<{ readonly content: string; readonly mode: number; readonly homeRelDst: string }>;
  readonly tmpfsHomeRel: readonly string[];
}

export interface LockedProcessProfile {
  readonly profile: HeadlessEngineProfile; readonly defaultIdleTimeoutMs: number;
  compileInvocation(ctx: LockedInvocationContext, patch: HeadlessHarnessPatch): CompiledInvocation;
  inspectPipeChunk(stream: 'stdout' | 'stderr', chunk: string): PipeInspectionResult;
}

export interface FleetStatusSnapshot {
  readonly slice: typeof LANE_SLICE; readonly activeLanes: number;
  readonly lanes: readonly LaneOwnershipManifest[];
  readonly quotaBlocked: Readonly<Record<HeadlessEngineProfile, string | null>>;
}

export interface DoctorCheck { readonly name: string; readonly ok: boolean; readonly detail: string; }
export interface WorkstationDoctorReport { readonly ok: boolean; readonly nodeVersion: string; readonly checks: readonly DoctorCheck[]; }

export interface LanePilotPort {
  launchHeadlessLane(req: HeadlessLaneRequest): Promise<HeadlessLaneReceipt>;
  readLaneStatus(query: { worktree?: string; laneName: string; mirrorDir?: string }): Promise<HeadlessLaneReceipt | null>;
  readFleetStatus(): Promise<FleetStatusSnapshot>;
  runWorkstationDoctor(): Promise<WorkstationDoctorReport>;
}
