// §8 merge criterion — no operational surface may reset, reactivate, rebind,
// allocate sequence numbers or mutate generation-scoped state independently of
// the link owner. The review accepted the call-site reasoning but required a
// complete operational source inventory instead of a grep claim: this spec
// enumerates every module of the trunk surface, pins every export it exposes,
// and proves mechanically that the generation-scoped mutation entry points are
// referenced from the owner alone.
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { TrunkLinkOwner } from '../../src/trunk/link.js';
import { createTrunkTestLink, TRUNK_TEST_ATTACHMENT } from './link-testkit.js';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '../../src');
const TRUNK = join(SRC, 'trunk');
const TRUNK_MODULES = [
  'catalogue.ts', 'credit.ts', 'handshake.ts', 'index.ts', 'labels.ts', 'lifecycle.ts',
  'link.ts', 'records.ts', 'seq.ts', 'state-sync.ts', 'terminal.ts', 'wire.ts',
];

/**
 * Every exported symbol of the trunk surface, per module, pinned exactly. A
 * new export is a reviewed addition to the operational inventory: the test
 * fails until this table is extended, so no module can grow an unreviewed
 * owner-scoped entry point.
 */
const INVENTORY: Record<string, string> = {
  'catalogue.ts': 'TRUNK_CAT_MAX_ROWS TRUNK_CAT_ROWS_PER_PART TRUNK_SNAPSHOT_MAX_JCS_BYTES TrunkAttachmentScope TrunkCatalogueBuildInput TrunkCatalogueChangePlan TrunkCatalogueDeltaBuild TrunkCatalogueDeltaInput TrunkCatalogueProjection TrunkCatalogueSlice TrunkCatalogueSnapshotBuild TrunkCatalogueSourceRow TrunkCatalogueStaging TrunkCatalogueStagingOptions TrunkCatalogueStagingResult TrunkCatalogueTruncationAudit TrunkSnapshotBudget buildTrunkCatalogueDeltas buildTrunkCatalogueSnapshot buildTrunkCatalogueTooLargeErr createTrunkCatalogueReducer createTrunkCatalogueStaging projectTrunkCatalogue trunkAttachmentKey trunkCatalogueChangePlan',
  'credit.ts': 'TrunkCreditLane TrunkCreditLaneOptions TrunkCreditLanePull TrunkCreditLaneRefusal createTrunkCreditLane',
  'handshake.ts': 'TRUNK_CHALLENGE_TTL_MS TRUNK_PROTOCOL_VERSION TRUNK_UPGRADE_MIN_MESSAGE_BYTES TrunkAuthCore TrunkInstanceBindContext TrunkLinkVerifier TrunkLinkVerifierOptions TrunkReadyInput TrunkUpgradeLimits TrunkVerifyAuthResult buildTrunkReady checkTrunkUpgradeLimits createTrunkLinkVerifier negotiateTrunkProtocolVersion rawEd25519PublicKey signTrunkAuth trunkEd25519Fingerprint verifyTrunkAuthSignature verifyTrunkInstanceBind',
  'index.ts': 'TRUNK_TERM_IN_MAX_RAW_BYTES',
  'labels.ts': 'TRUNK_LABEL_MAX_JCS_BYTES TRUNK_LABEL_MAX_UTF8_BYTES TRUNK_LABEL_TRUNCATION_PREFIX_BYTES sanitizeTrunkLabel trunkLabelJcsBytes trunkLabelUtf8Bytes',
  'lifecycle.ts': 'TRUNK_REFRESH_NONCE_TTL_MS TRUNK_REFRESH_NONCE_VERSION TrunkEnrolLifecycleInput TrunkEnrolLifecycleKind TrunkEnrolRefreshCore TrunkLinkPhase TrunkLinkRole TrunkRecordAdmission TrunkRecordBuild TrunkRecordRefusal TrunkRecordVerdict TrunkRefreshChallenge TrunkRefreshTuple TrunkRefreshVerifier TrunkRefreshVerifierOptions TrunkRefreshVerify TrunkRefreshVerifyRequest buildTrunkEnrolLifecycle buildTrunkPing buildTrunkPong createTrunkRefreshVerifier isTrunkLifecycleRecord signTrunkEnrolRefresh trunkClientFamily trunkInboundVerdict trunkNonBrowserHeaderViolation trunkOutboundVerdict trunkRecordDirection',
  'link.ts': 'TrunkInboundAcceptance TrunkInboundRefusal TrunkInboundResult TrunkInstanceStatus TrunkLifecycleToken TrunkLinkCapability TrunkLinkCreditLedger TrunkLinkDirection TrunkLinkOperations TrunkLinkOwner TrunkLinkOwnerOptions TrunkLinkPhase TrunkLinkRole TrunkLinkSnapshot TrunkLinkTerminalBind TrunkLinkTerminalBindRequest TrunkLinkTerminalClose TrunkLinkTerminalDispatch TrunkLinkTerminalOpen TrunkLinkTerminalRefusal TrunkLinkTerminalReopen TrunkLinkTerminalResume TrunkLinkTerminalTranslation TrunkLinkTermination TrunkOpenVerdict TrunkOutboundResult TrunkPropagationAck TrunkTerminalHandle TrunkTransport createTrunkLinkOwner',
  'records.ts': 'TRUNK_CAT_RECORD_ENVELOPE_MAX_JCS_BYTES TRUNK_CAT_ROW_MAX_JCS_BYTES TRUNK_STATE_ENTRY_MAX_JCS_BYTES TRUNK_STATE_PART_ENVELOPE_MAX_JCS_BYTES TRUNK_STATE_PART_MAX_JCS_BYTES TRUNK_SX_EVENT_MAX_ENVELOPE_BYTES TRUNK_SX_EVENT_MAX_PAYLOAD_BYTES TrunkRecordValidation TrunkSchemaErrorCode validateTrunkEnvelope validateTrunkRecord',
  'seq.ts': 'TrunkLinkSequencer TrunkSInput TrunkSequencePort TrunkSequenceSnapshot createTrunkLinkSequencer takeTrunkS',
  'state-sync.ts': 'TRUNK_ACTIVATION_DEADLINE_MS TRUNK_STATE_MAX_GRANTS TRUNK_STATE_MAX_PARTS TRUNK_STATE_MAX_REVOCATIONS TRUNK_STATE_PART_MAX_ENTRIES TrunkActivationGate TrunkActivationPredicate TrunkAppliedAuthority TrunkAuthorityImage TrunkAuthorityImageBuild TrunkAuthorityImageInput TrunkAuthorityStageResult TrunkAuthorityStaging TrunkAuthorityStagingOptions TrunkGrantEntry TrunkRevocationEntry buildTrunkAuthorityImage buildTrunkStateActive buildTrunkStateApplied createTrunkActivationGate createTrunkAuthorityStaging',
  'terminal.ts': 'TRUNK_TERM_ACKED_WINDOW TRUNK_TERM_CHUNK_MAX_RAW_BYTES TRUNK_TERM_COALESCE_WINDOW_MS TRUNK_TERM_DEFAULT_CHANNEL TRUNK_TERM_ENDED_EPOCHS TRUNK_TERM_IN_MAX_RAW_BYTES TRUNK_TERM_IN_WINDOW_BYTES TRUNK_TERM_IN_WINDOW_RECORDS TRUNK_TERM_UNACKED_LOG_CAP TrunkDedupRecordResult TrunkTermAckBatch TrunkTermApplyOutcome TrunkTermChunk TrunkTermEmitContext TrunkTermEpochRef TrunkTermInSyncInput TrunkTermInputAck TrunkTermInputResult TrunkTermOpenInput TrunkTermOutBatch TrunkTermOutputState TrunkTermSyncReplay TrunkTerminalAllocation TrunkTerminalChannel TrunkTerminalChannelState TrunkTerminalConfirmation TrunkTerminalTable buildTrunkResume buildTrunkTermAckRecords buildTrunkTermGap buildTrunkTermInSync buildTrunkTermOpen buildTrunkTermOpened buildTrunkTermOutRecords buildTrunkTermSynced createTrunkInputDedupLog createTrunkTermOutputApplier createTrunkTerminalTable isTrunkTerminalChannelNumber isWithinTrunkTermInWindow',
  'wire.ts': 'TRUNK_CATALOGUE_RECORD_MAX_BYTES TRUNK_DAY1_RECORD_MAX_BYTES TRUNK_FRAME_PREFIX_BYTES TRUNK_RECORD_MAX_BYTES TRUNK_TERM_IN_MAX_RAW_BYTES TRUNK_TERM_OUT_MAX_DATA_B64_CHARS TRUNK_TERM_OUT_MAX_RAW_BYTES TrunkWireError TrunkWireErrorCode decodeTrunkFrame encodeTrunkFrame trunkRecordJcsBytes trunkRecordMaxEncodedBytes',
};

interface SourceFile {
  readonly path: string;
  readonly text: string;
}

const readTs = (path: string): SourceFile => ({ path, text: readFileSync(path, 'utf8') });

const walk = (dir: string): SourceFile[] => {
  const files: SourceFile[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(full));
    else if (entry.name.endsWith('.ts')) files.push(readTs(full));
  }
  return files;
};

/** `export function|const|class|interface|type|enum NAME` and `export { ... }`. */
const exportsOf = (text: string): string[] => {
  const names = new Set<string>();
  for (const match of text.matchAll(
    /^export\s+(?:declare\s+)?(?:async\s+)?(?:function|const|let|class|interface|type|enum)\s+(\w+)/gm,
  )) names.add(match[1] as string);
  for (const match of text.matchAll(/^export\s+(?:type\s+)?\{([^}]*)\}/gm)) {
    for (const part of (match[1] as string).split(',')) {
      const name = part.trim().replace(/^type\s+/, '').split(/\s+as\s+/).pop()?.trim();
      if (name !== undefined && name !== '') names.add(name);
    }
  }
  return [...names].sort();
};

/**
 * §8: the entry points that reset, reactivate, rebind, allocate a sequence
 * number or mutate generation-scoped state. Each may only be referenced by the
 * owner itself; a second referencing file is a second owner.
 */
const OWNER_ONLY = [
  'beginGeneration(',
  'resetConnectionLocalState(',
  'clearOutbound(',
  'installLedger(',
  'authority.reset(',
  'onTransition(',
  'sequencer()',
  '.reconnect(',
] as const;

const referencing = (files: readonly SourceFile[], token: string): string[] => files
  .filter((file) => file.text.includes(token))
  .map((file) => relative(SRC, file.path))
  .sort();

const activeOwner = (): TrunkLinkOwner => createTrunkTestLink({
  attachment: TRUNK_TEST_ATTACHMENT, authorizedNodes: ['node-1'], role: 'node',
});

describe('RM-C §8 operational source inventory', () => {
  it('enumerates exactly the trunk modules and exports no unreviewed surface', () => {
    const modules = readdirSync(TRUNK, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
      .map((entry) => entry.name)
      .sort();
    expect(modules).toEqual(TRUNK_MODULES);
    for (const [name, expected] of Object.entries(INVENTORY)) {
      expect(exportsOf(readTs(join(TRUNK, name)).text).join(' '), name).toBe(expected);
    }
  });

  it('references every generation-scoped mutator from the owner module alone', () => {
    // The whole operational tree is scanned, not one directory: trunk, the
    // relay credit baseline it borrows and the session credit it reuses.
    const files = [
      ...walk(TRUNK),
      ...walk(join(SRC, 'remote')),
      readTs(join(SRC, 'sessions', 'relay-credit.ts')),
    ];
    expect(files.length).toBeGreaterThan(TRUNK_MODULES.length);
    const referrers = Object.fromEntries(
      OWNER_ONLY.map((token) => [token, referencing(files, token)]),
    );
    // `sequencer()`, `onTransition(` and `.reconnect(` have no caller at all:
    // the owner hands the lane its operations, and no module resets or rewires
    // a generation. The remaining mutators are owner-only.
    expect(referrers).toEqual({
      'beginGeneration(': ['trunk/link.ts'],
      'resetConnectionLocalState(': ['trunk/link.ts'],
      'clearOutbound(': ['trunk/link.ts'],
      'installLedger(': ['trunk/link.ts'],
      'authority.reset(': ['trunk/link.ts'],
      'onTransition(': [],
      'sequencer()': [],
      '.reconnect(': [],
    });
  });

  it('exposes no generation-scoped mutator on the live owner or its operations', () => {
    const link = activeOwner();
    const surface = [...Object.keys(link), ...Object.keys(link.operations())];
    const mutators = surface.filter((name) => (
      /^(reconnect|reset|activate|reactivate|rebind|install|transition)/.test(name)
      || /(sequencer|activationGate|onTransition|registry)$/.test(name)
    ));
    expect(mutators).toEqual([]);
    // The one generation transition is the authenticated lifecycle entry.
    expect(() => link.beginGeneration(2, link.lifecycleToken())).not.toThrow();
  });
});
