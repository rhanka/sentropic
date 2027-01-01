// §8 merge criterion — no operational surface may reset, reactivate, rebind,
// allocate sequence numbers or mutate generation-scoped state independently of
// the link owner. The sources are read through the TypeScript compiler: the
// operational module set is the import closure of the trunk entry points, the
// exports of every module are enumerated from their syntax trees, the
// generation-scoped mutators are resolved to their declaration symbols and
// their referrers are the files that reference those symbols, and the live
// owner is inspected with `Reflect.ownKeys` while it is active and while it is
// refreshing authority. The dependency closure is paired with the consumer
// inventory: every production module outside trunk/ that imports a trunk
// module is pinned exactly, so an independent operational consumer cannot
// appear outside the reviewed entry points.
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';
import {
  appHandshakeSteps, assertTraceInvariants, createTraceModel, nodeHandshakeSteps, nodeRefreshSteps,
  runTraceSteps, type TraceModel, type TraceStep,
} from './link-trace-model.js';
import { TRUNK_TEST_ATTACHMENT, createTrunkTestLink, terminalCapFor } from './link-testkit.js';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '../../src');
const TRUNK = join(SRC, 'trunk');

/** The reviewed modules a consumer of the trunk surface may import. */
const ENTRY_POINTS = ['trunk/index.ts', 'trunk/link.ts', 'trunk/claude-change.ts'] as const;

/**
 * §8: the complete operational dependency closure of those entry points,
 * resolved transitively from their relative imports. Every operational module
 * is reachable from an entry point, so the closure needs no extra module: a
 * module that only the trunk may touch is either part of it or unreachable.
 */
const OPERATIONAL_CLOSURE = [
  // SessionTurnEvent and its transitive type dependencies enter through sx.ts.
  'config.ts',
  'messaging/canonical-json.ts',
  'remote/credit-baseline.ts',
  'runtime/admission.ts',
  'runtime/custody-types.ts',
  'runtime/generation.ts',
  'runtime/receipts.ts',
  'runtime/registration.ts',
  'sessions/registry-types.ts',
  'sessions/relay-credit.ts',
  'sessions/relay-wire.ts',
  'sessions/turn.ts',
  'sessions/workspace-binding.ts',
  'speech/config.ts',
  'trunk/catalogue.ts',
  'trunk/claude-change.ts',
  'trunk/credit.ts',
  'trunk/handshake.ts',
  'trunk/index.ts',
  'trunk/labels.ts',
  'trunk/lifecycle.ts',
  'trunk/link.ts',
  'trunk/phone.ts',
  'trunk/records.ts',
  'trunk/seq.ts',
  'trunk/session-files.ts',
  'trunk/session-options.ts',
  'trunk/state-sync.ts',
  'trunk/sx-vectors.ts',
  'trunk/sx.ts',
  'trunk/terminal.ts',
  'trunk/wire.ts',
] as const;

const TRUNK_MODULES = [
  'catalogue.ts', 'claude-change.ts', 'credit.ts', 'handshake.ts', 'index.ts', 'labels.ts', 'lifecycle.ts',
  'link.ts', 'phone.ts', 'records.ts', 'seq.ts', 'session-files.ts', 'session-options.ts', 'state-sync.ts', 'sx-vectors.ts', 'sx.ts',
  'terminal.ts', 'wire.ts',
] as const;

/**
 * §8: the production consumers of the trunk surface, one `file -> module#name`
 * line per imported name, pinned exactly. A new consumer fails here
 * until it is reviewed into this table, and a reviewed entry may import the
 * declared entry points only: the standalone bounded-algorithm factories stay
 * reachable from trunk-internal and test code, never from a second
 * operational surface in production.
 */
const PINNED_CONSUMERS: readonly string[] = [
  'workstation/catalogue-privacy/privacy.ts -> trunk/index.ts#TrunkCatalogueSourceRow',
  'workstation/catalogue-privacy/privacy.ts -> trunk/index.ts#sanitizeTrunkLabel',
  'workstation/catalogue-privacy/types.ts -> trunk/index.ts#TrunkCatalogueSourceRow',
  // Type only: adapter finish reasons and permission decisions/results use the wire contract.
  'workstation/conversation/adapters/contract.ts -> trunk/index.ts#SxData',
  'workstation/conversation/adapters/contract.ts -> trunk/index.ts#SxDelivery',
  'workstation/conversation/adapters/contract.ts -> trunk/index.ts#SxPermission',
  'workstation/conversation/answers.ts -> trunk/index.ts#SxDelivery',
  'workstation/conversation/answers.ts -> trunk/index.ts#SxPermission',
  // Phone replies reuse the standard SX validation and canonical byte limit.
  'workstation/conversation/answers.ts -> trunk/index.ts#TRUNK_DAY1_RECORD_MAX_BYTES',
  'workstation/conversation/answers.ts -> trunk/index.ts#isSxRecord',
  'workstation/conversation/answers.ts -> trunk/index.ts#trunkRecordJcsBytes',
  // Type only: the workstation projects display fields from the public approval contract.
  'workstation/conversation/approval.ts -> trunk/index.ts#SxApproval',
  // The change coordinator builds station replies and consumes orders using the shared wire contract.
  'workstation/conversation/claude-change.ts -> trunk/claude-change.ts#ClaudeDoubt',
  'workstation/conversation/claude-change.ts -> trunk/claude-change.ts#ClaudeFinal',
  'workstation/conversation/claude-change.ts -> trunk/claude-change.ts#ClaudeName',
  'workstation/conversation/claude-change.ts -> trunk/claude-change.ts#ClaudeOrder',
  'workstation/conversation/claude-change.ts -> trunk/claude-change.ts#ClaudeRefusal',
  'workstation/conversation/claude-change.ts -> trunk/claude-change.ts#ClaudeState',
  'workstation/conversation/claude-change.ts -> trunk/claude-change.ts#ClaudeToken',
  'workstation/conversation/claude-change.ts -> trunk/claude-change.ts#claudeLabels',
  'workstation/conversation/claude-change.ts -> trunk/claude-change.ts#claudeOff',
  // Profile parsing uses the contract’s supported model names.
  'workstation/conversation/claude-profile.ts -> trunk/claude-change.ts#ClaudeName',
  'workstation/conversation/claude-profile.ts -> trunk/claude-change.ts#claudeNames',
  'workstation/conversation/claude-turns.ts -> trunk/index.ts#SxData',
  'workstation/conversation/history.ts -> trunk/index.ts#TRUNK_DAY1_RECORD_MAX_BYTES',
  'workstation/conversation/history.ts -> trunk/index.ts#trunkRecordJcsBytes',
  'workstation/conversation/history.ts -> trunk/index.ts#validateTrunkEnvelope',
  'workstation/conversation/index.ts -> trunk/index.ts#SessionFileRequest',
  'workstation/conversation/index.ts -> trunk/index.ts#SessionFilesOption',
  // Conversation ingress validates Claude frames before dispatch.
  'workstation/conversation/index.ts -> trunk/index.ts#isClaudeFrame',
  'workstation/conversation/index.ts -> trunk/index.ts#isSessionFileRequest',
  'workstation/conversation/index.ts -> trunk/index.ts#isSessionOptionsQuery',
  'workstation/conversation/index.ts -> trunk/index.ts#isSxRecord',
  'workstation/conversation/index.ts -> trunk/index.ts#isSxWatch',
  'workstation/conversation/journal.ts -> trunk/index.ts#SxPermission',
  // Type only: journal capability metadata uses the wire qualification values.
  'workstation/conversation/journal.ts -> trunk/index.ts#SxQualification',
  'workstation/conversation/journal.ts -> trunk/index.ts#SxWatch',
  'workstation/conversation/journal.ts -> trunk/index.ts#TRUNK_DAY1_RECORD_MAX_BYTES',
  'workstation/conversation/journal.ts -> trunk/index.ts#acceptsSxWatch',
  'workstation/conversation/journal.ts -> trunk/index.ts#isSxRecord',
  'workstation/conversation/journal.ts -> trunk/index.ts#trunkRecordJcsBytes',
  // The words sent with a file fit the byte bounds of a terminal entry.
  'workstation/conversation/session-file-text.ts -> trunk/index.ts#SESSION_FILE_TEXT_BYTES',
  'workstation/conversation/session-file-text.ts -> trunk/index.ts#SessionFileRefusal',
  'workstation/conversation/session-file-text.ts -> trunk/index.ts#SessionFileType',
  'workstation/conversation/session-file-text.ts -> trunk/index.ts#TRUNK_TERM_IN_MAX_RAW_BYTES',
  // The session stream routes typed Claude queries and orders to the station coordinator.
  'workstation/conversation/stream.ts -> trunk/index.ts#ClaudeInbound',
  'workstation/conversation/stream.ts -> trunk/index.ts#SxPermission',
  'workstation/conversation/stream.ts -> trunk/index.ts#SxWatch',
  'workstation/conversation/wait-notices.ts -> trunk/index.ts#SxPermission',
  // Screen output validates outgoing station frames before publishing.
  'workstation/conversation/wire-screen.ts -> trunk/claude-change.ts#isClaudeFrame',
  'workstation/conversation/wire-screen.ts -> trunk/index.ts#SxEvent',
  'workstation/conversation/wire-screen.ts -> trunk/index.ts#isSessionFileResponse',
  'workstation/conversation/wire-screen.ts -> trunk/index.ts#isSessionOptionsState',
  'workstation/conversation/wire-screen.ts -> trunk/index.ts#isSxRecord',
  'workstation/conversation/wire-screen.ts -> trunk/index.ts#sanitizeTrunkLabel',
  'workstation/conversation/wire-screen.ts -> trunk/index.ts#trunkLabelJcsBytes',
  'workstation/conversation/wire-screen.ts -> trunk/index.ts#trunkLabelUtf8Bytes',
  'workstation/conversation/wire-text.ts -> trunk/index.ts#SxData',
  'workstation/conversation/wire-text.ts -> trunk/index.ts#SxEvent',
  'workstation/link/node-adapter.ts -> trunk/index.ts#TrunkAttachmentScope',
  'workstation/link/node-adapter.ts -> trunk/index.ts#TrunkInboundResult',
  'workstation/link/node-adapter.ts -> trunk/index.ts#TrunkLinkCapability',
  'workstation/link/node-adapter.ts -> trunk/index.ts#TrunkLinkOwner',
  'workstation/link/node-adapter.ts -> trunk/index.ts#TrunkLinkPhase',
  'workstation/link/node-adapter.ts -> trunk/index.ts#TrunkLinkTermination',
  'workstation/link/node-adapter.ts -> trunk/index.ts#TrunkOutboundResult',
  'workstation/link/node-adapter.ts -> trunk/index.ts#TrunkTransport',
  'workstation/link/node-adapter.ts -> trunk/index.ts#createTrunkLinkOwner',
  // Attached files: the workstation checks identifiers, limits and replies with the shared wire contract.
  'workstation/local/h2a/runtime/remote-agent/file-directory.ts -> trunk/index.ts#sessionFileId',
  'workstation/local/h2a/runtime/remote-agent/file-directory.ts -> trunk/index.ts#sessionFileName',
  'workstation/local/h2a/runtime/remote-agent/file-store.ts -> trunk/index.ts#SESSION_FILE_MAX_BYTES',
  'workstation/local/h2a/runtime/remote-agent/file-store.ts -> trunk/index.ts#SESSION_FILE_MAX_COUNT',
  'workstation/local/h2a/runtime/remote-agent/file-store.ts -> trunk/index.ts#SESSION_FILE_PIECE_BYTES',
  'workstation/local/h2a/runtime/remote-agent/file-store.ts -> trunk/index.ts#SESSION_IMAGE_MAX_BYTES',
  'workstation/local/h2a/runtime/remote-agent/file-store.ts -> trunk/index.ts#SessionFilePiece',
  'workstation/local/h2a/runtime/remote-agent/file-store.ts -> trunk/index.ts#SessionFileRefusal',
  'workstation/local/h2a/runtime/remote-agent/file-store.ts -> trunk/index.ts#SessionFileReply',
  'workstation/local/h2a/runtime/remote-agent/file-store.ts -> trunk/index.ts#SessionFileStart',
  'workstation/local/h2a/runtime/remote-agent/file-store.ts -> trunk/index.ts#SessionFileType',
  'workstation/local/h2a/runtime/remote-agent/file-types.ts -> trunk/index.ts#SessionFileType',
  'workstation/local/h2a/runtime/remote-agent/phone-auth.ts -> trunk/index.ts#PhoneArgs',
  // Phone key checks use isPhoneBytes, which only inspects its argument.
  'workstation/local/h2a/runtime/remote-agent/phone-code.ts -> trunk/index.ts#isPhoneBytes',
  'workstation/local/h2a/runtime/remote-agent/phone.ts -> trunk/index.ts#PHONE_MAX_BYTES',
  'workstation/local/h2a/runtime/remote-agent/phone.ts -> trunk/index.ts#PhoneArgs',
  'workstation/local/h2a/runtime/remote-agent/phone.ts -> trunk/index.ts#PhoneCode',
  'workstation/local/h2a/runtime/remote-agent/phone.ts -> trunk/index.ts#PhoneOp',
  'workstation/local/h2a/runtime/remote-agent/phone.ts -> trunk/index.ts#PhoneReply',
  'workstation/local/h2a/runtime/remote-agent/phone.ts -> trunk/index.ts#PhoneRow',
  'workstation/local/h2a/runtime/remote-agent/phone.ts -> trunk/index.ts#isPhoneReply',
  'workstation/local/h2a/runtime/remote-agent/phone.ts -> trunk/index.ts#isPhoneRequest',
  'workstation/local/h2a/runtime/remote-agent/share-all.ts -> trunk/index.ts#isPhoneName',
  'workstation/local/h2a/runtime/remote-agent/terminal-bridge.ts -> trunk/index.ts#SESSION_FILE_MAX_BYTES',
  'workstation/local/h2a/runtime/remote-agent/terminal-bridge.ts -> trunk/index.ts#SESSION_FILE_MAX_COUNT',
  'workstation/local/h2a/runtime/remote-agent/terminal-bridge.ts -> trunk/index.ts#SessionFileReply',
  'workstation/local/h2a/runtime/remote-agent/terminal-bridge.ts -> trunk/index.ts#SessionFilesOption',
  // Type only: the terminal input adapter uses the shared order, outcome and refusal types.
  'workstation/local/h2a/runtime/remote-agent/terminal-input.ts -> trunk/claude-change.ts#ClaudeFinal',
  'workstation/local/h2a/runtime/remote-agent/terminal-input.ts -> trunk/claude-change.ts#ClaudeOrder',
  'workstation/local/h2a/runtime/remote-agent/terminal-input.ts -> trunk/claude-change.ts#ClaudeRefusal',
  // The trunk client recognizes validated Claude frames for relay.
  'workstation/local/h2a/runtime/remote-agent/trunk-client.ts -> trunk/claude-change.ts#isClaudeFrame',
  'workstation/local/h2a/runtime/remote-agent/trunk-client.ts -> trunk/index.ts#PHONE_CALL_ID',
  // The relay contract uses the shared frame validator and byte bounds; each only inspects its argument.
  'workstation/local/h2a/runtime/remote-agent/trunk-contract.ts -> trunk/claude-change.ts#CLAUDE_FRAME_BYTES',
  'workstation/local/h2a/runtime/remote-agent/trunk-contract.ts -> trunk/claude-change.ts#isClaudeFrame',
  'workstation/local/h2a/runtime/remote-agent/trunk-contract.ts -> trunk/index.ts#PHONE_MAX_BYTES',
  'workstation/local/h2a/runtime/remote-agent/types.ts -> trunk/index.ts#sessionFileId',
  // The portfolio record keeps its names within the bounds of the row labels.
  'workstation/portfolio/record.ts -> trunk/index.ts#TRUNK_LABEL_MAX_JCS_BYTES',
  'workstation/portfolio/record.ts -> trunk/index.ts#TRUNK_LABEL_MAX_UTF8_BYTES',
  'workstation/portfolio/record.ts -> trunk/index.ts#trunkLabelJcsBytes',
  'workstation/portfolio/record.ts -> trunk/index.ts#trunkLabelUtf8Bytes',
  // The picker maps terminal rows to the contract’s model names and effort tokens.
  'workstation/terminal/claude-picker.ts -> trunk/claude-change.ts#ClaudeName',
  'workstation/terminal/claude-picker.ts -> trunk/claude-change.ts#ClaudeToken',
  'workstation/terminal/claude-picker.ts -> trunk/claude-change.ts#claudeLabels',
  'workstation/terminal/claude-picker.ts -> trunk/claude-change.ts#claudeNames',
];

/**
 * Every exported symbol of each trunk module, pinned exactly. A new export is
 * a reviewed addition to the operational inventory: the test fails until this
 * table is extended, so no module can grow an unreviewed owner-scoped entry
 * point. `index.ts` re-exports these modules and is pinned to their union by
 * the re-export test below.
 */
const INVENTORY: Record<string, string> = {
  'catalogue.ts': 'TRUNK_CAT_MAX_ROWS TRUNK_CAT_ROWS_PER_PART TRUNK_SNAPSHOT_MAX_JCS_BYTES TrunkAttachmentScope TrunkCatalogueBuildInput TrunkCatalogueChangePlan TrunkCatalogueDeltaBuild TrunkCatalogueDeltaInput TrunkCatalogueProjection TrunkCatalogueSlice TrunkCatalogueSnapshotBuild TrunkCatalogueSourceRow TrunkCatalogueStaging TrunkCatalogueStagingOptions TrunkCatalogueStagingResult TrunkCatalogueTruncationAudit TrunkSnapshotBudget buildTrunkCatalogueDeltas buildTrunkCatalogueSnapshot buildTrunkCatalogueTooLargeErr createTrunkCatalogueReducer createTrunkCatalogueStaging projectTrunkCatalogue trunkAttachmentKey trunkCatalogueChangePlan',
  'claude-change.ts': 'CLAUDE_FRAME_BYTES ClaudeAction ClaudeChoice ClaudeCurrent ClaudeDoubt ClaudeFinal ClaudeFrame ClaudeInbound ClaudeLevel ClaudeModel ClaudeName ClaudeOrder ClaudeOutbound ClaudeQuery ClaudeRefusal ClaudeState ClaudeToken claudeLabels claudeNames claudeOff isClaudeAction isClaudeFrame',
  'credit.ts': 'TrunkCreditLane TrunkCreditLaneOptions TrunkCreditLanePull TrunkCreditLaneRefusal createTrunkCreditLane',
  'handshake.ts': 'TRUNK_CHALLENGE_TTL_MS TRUNK_PROTOCOL_VERSION TRUNK_UPGRADE_MIN_MESSAGE_BYTES TrunkAuthCore TrunkInstanceBindContext TrunkLinkVerifier TrunkLinkVerifierOptions TrunkReadyInput TrunkUpgradeLimits TrunkVerifyAuthResult buildTrunkReady checkTrunkUpgradeLimits createTrunkLinkVerifier negotiateTrunkProtocolVersion rawEd25519PublicKey signTrunkAuth trunkEd25519Fingerprint verifyTrunkAuthSignature verifyTrunkInstanceBind',
  'labels.ts': 'TRUNK_LABEL_MAX_JCS_BYTES TRUNK_LABEL_MAX_UTF8_BYTES TRUNK_LABEL_TRUNCATION_PREFIX_BYTES sanitizeTrunkLabel trunkLabelJcsBytes trunkLabelUtf8Bytes',
  'lifecycle.ts': 'TRUNK_REFRESH_NONCE_TTL_MS TRUNK_REFRESH_NONCE_VERSION TrunkEnrolLifecycleInput TrunkEnrolLifecycleKind TrunkEnrolRefreshCore TrunkLinkPhase TrunkLinkRole TrunkRecordAdmission TrunkRecordBuild TrunkRecordRefusal TrunkRecordVerdict TrunkRefreshChallenge TrunkRefreshTuple TrunkRefreshVerifier TrunkRefreshVerifierOptions TrunkRefreshVerify TrunkRefreshVerifyRequest buildTrunkEnrolLifecycle buildTrunkPing buildTrunkPong createTrunkRefreshVerifier isTrunkLifecycleRecord signTrunkEnrolRefresh trunkClientFamily trunkInboundVerdict trunkNonBrowserHeaderViolation trunkOutboundVerdict trunkRecordDirection',
  'link.ts': 'TrunkInboundAcceptance TrunkInboundRefusal TrunkInboundResult TrunkInstanceStatus TrunkLifecycleToken TrunkLinkCapability TrunkLinkCreditLedger TrunkLinkDirection TrunkLinkOperations TrunkLinkOwner TrunkLinkOwnerOptions TrunkLinkPhase TrunkLinkRole TrunkLinkSnapshot TrunkLinkTerminalBind TrunkLinkTerminalBindRequest TrunkLinkTerminalClose TrunkLinkTerminalDispatch TrunkLinkTerminalOpen TrunkLinkTerminalRefusal TrunkLinkTerminalReopen TrunkLinkTerminalResume TrunkLinkTerminalTranslation TrunkLinkTermination TrunkOpenVerdict TrunkOutboundResult TrunkPropagationAck TrunkTerminalHandle TrunkTransport createTrunkLinkOwner',
  // isPhoneBytes only inspects its argument.
  'phone.ts': 'PHONE_CALL_ID PHONE_MAX_BYTES PhoneArgs PhoneCode PhoneGrants PhoneOp PhoneReply PhoneRequest PhoneRow PhoneValue isPhoneBytes isPhoneName isPhoneReply isPhoneRequest phoneCodes',
  'records.ts': 'TRUNK_CAT_RECORD_ENVELOPE_MAX_JCS_BYTES TRUNK_CAT_ROW_MAX_JCS_BYTES TRUNK_STATE_ENTRY_MAX_JCS_BYTES TRUNK_STATE_PART_ENVELOPE_MAX_JCS_BYTES TRUNK_STATE_PART_MAX_JCS_BYTES TRUNK_SX_EVENT_MAX_ENVELOPE_BYTES TRUNK_SX_EVENT_MAX_PAYLOAD_BYTES TrunkRecordValidation TrunkSchemaErrorCode validateTrunkEnvelope validateTrunkRecord',
  'seq.ts': 'TrunkLinkSequencer TrunkSInput TrunkSequencePort TrunkSequenceSnapshot createTrunkLinkSequencer takeTrunkS',
  'session-files.ts': 'SESSION_EXTENSION_KEYS SESSION_FILE_MAX_BYTES SESSION_FILE_MAX_COUNT SESSION_FILE_PIECE_BYTES SESSION_FILE_REFUSALS SESSION_FILE_TEXT_BYTES SESSION_FILE_TYPES SESSION_IMAGE_MAX_BYTES SessionExtension SessionFilePiece SessionFileRefusal SessionFileReply SessionFileRequest SessionFileResponse SessionFileStart SessionFileType isSessionFileRequest isSessionFileResponse sessionExtension sessionExtensionFits sessionFileId sessionFileName sessionKeys',
  'session-options.ts': 'SessionFilesOption SessionOptionsQuery SessionOptionsState isSessionOptionsQuery isSessionOptionsState',
  'state-sync.ts': 'TRUNK_ACTIVATION_DEADLINE_MS TRUNK_STATE_MAX_GRANTS TRUNK_STATE_MAX_PARTS TRUNK_STATE_MAX_REVOCATIONS TRUNK_STATE_PART_MAX_ENTRIES TrunkActivationGate TrunkActivationPredicate TrunkAppliedAuthority TrunkAuthorityImage TrunkAuthorityImageBuild TrunkAuthorityImageInput TrunkAuthorityStageResult TrunkAuthorityStaging TrunkAuthorityStagingOptions TrunkGrantEntry TrunkRevocationEntry buildTrunkAuthorityImage buildTrunkStateActive buildTrunkStateApplied createTrunkActivationGate createTrunkAuthorityStaging',
  'sx-vectors.ts': 'sxWireVectors',
  'sx.ts': 'SxApproval SxCapabilities SxData SxDecision SxDelivery SxEnvelope SxEvent SxInput SxPermission SxPreview SxQualification SxRecord SxStatus SxTurn SxWatch acceptsSxWatch isSxRecord isSxWatch',
  'terminal.ts': 'TRUNK_TERM_ACKED_WINDOW TRUNK_TERM_CHUNK_MAX_RAW_BYTES TRUNK_TERM_COALESCE_WINDOW_MS TRUNK_TERM_DEFAULT_CHANNEL TRUNK_TERM_ENDED_EPOCHS TRUNK_TERM_IN_MAX_RAW_BYTES TRUNK_TERM_IN_WINDOW_BYTES TRUNK_TERM_IN_WINDOW_RECORDS TRUNK_TERM_UNACKED_LOG_CAP TrunkDedupRecordResult TrunkTermAckBatch TrunkTermApplyOutcome TrunkTermChunk TrunkTermEmitContext TrunkTermEpochRef TrunkTermInSyncInput TrunkTermInputAck TrunkTermInputResult TrunkTermOpenInput TrunkTermOutBatch TrunkTermOutputState TrunkTermSyncReplay TrunkTerminalAllocation TrunkTerminalChannel TrunkTerminalChannelState TrunkTerminalConfirmation TrunkTerminalTable buildTrunkResume buildTrunkTermAckRecords buildTrunkTermGap buildTrunkTermInSync buildTrunkTermOpen buildTrunkTermOpened buildTrunkTermOutRecords buildTrunkTermSynced createTrunkInputDedupLog createTrunkTermOutputApplier createTrunkTerminalTable isTrunkTerminalChannelNumber isWithinTrunkTermInWindow',
  'wire.ts': 'TRUNK_CATALOGUE_RECORD_MAX_BYTES TRUNK_DAY1_RECORD_MAX_BYTES TRUNK_FRAME_PREFIX_BYTES TRUNK_RECORD_MAX_BYTES TRUNK_SX_DECISIONS TRUNK_TERM_IN_MAX_RAW_BYTES TRUNK_TERM_OUT_MAX_DATA_B64_CHARS TRUNK_TERM_OUT_MAX_RAW_BYTES TrunkWireError TrunkWireErrorCode decodeTrunkFrame encodeTrunkFrame trunkRecordJcsBytes trunkRecordMaxEncodedBytes',
};

/**
 * §8: every entry point that resets, reactivates, rebinds, allocates sequence
 * numbers or mutates generation-scoped state, as declaration symbols, each
 * classified by its authorized referrers inside the operational closure — a
 * referencing file outside the list is a second owner. Sequence allocation
 * is owner-held (`link.ts` creates and resets the sequencers; the bounded
 * builders only spend a port or a number the owner issued through
 * `TrunkSequencePort.next`/`observe` and `takeTrunkS`). Terminal bindings,
 * catalogue staging and authority staging are created by the owner alone.
 * The credit lane, the standalone catalogue staging and the standalone
 * activation gate have no production referrer today: pinning the empty set
 * means wiring one in anywhere — owner included — is a reviewed change to
 * this table, never a silent second surface.
 */
interface MutatorEntry {
  readonly surface: string;
  readonly module: string;
  readonly referrers: readonly string[];
}

const MUTATORS: readonly MutatorEntry[] = [
  // Owner internals (link.ts only, by construction).
  { surface: 'resetConnectionLocalState', module: 'trunk/link.ts', referrers: ['trunk/link.ts'] },
  { surface: 'clearOutbound', module: 'trunk/link.ts', referrers: ['trunk/link.ts'] },
  { surface: 'installLedger', module: 'trunk/link.ts', referrers: ['trunk/link.ts'] },
  // Sequence allocation and observation (seq.ts).
  { surface: 'createTrunkLinkSequencer', module: 'trunk/seq.ts', referrers: ['trunk/link.ts'] },
  { surface: 'TrunkLinkSequencer.reset', module: 'trunk/seq.ts', referrers: ['trunk/link.ts'] },
  { surface: 'TrunkSequencePort.next', module: 'trunk/seq.ts', referrers: ['trunk/credit.ts', 'trunk/handshake.ts', 'trunk/link.ts', 'trunk/seq.ts', 'trunk/state-sync.ts', 'trunk/terminal.ts'] },
  { surface: 'TrunkSequencePort.observe', module: 'trunk/seq.ts', referrers: ['trunk/catalogue.ts', 'trunk/link.ts'] },
  { surface: 'takeTrunkS', module: 'trunk/seq.ts', referrers: ['trunk/catalogue.ts', 'trunk/handshake.ts', 'trunk/lifecycle.ts', 'trunk/state-sync.ts', 'trunk/terminal.ts'] },
  // Terminal bindings (terminal.ts): the table exists only inside the owner.
  { surface: 'createTrunkTerminalTable', module: 'trunk/terminal.ts', referrers: ['trunk/link.ts'] },
  { surface: 'TrunkTerminalTable.allocate', module: 'trunk/terminal.ts', referrers: ['trunk/link.ts'] },
  { surface: 'TrunkTerminalTable.confirm', module: 'trunk/terminal.ts', referrers: ['trunk/link.ts'] },
  { surface: 'TrunkTerminalTable.updateRecovery', module: 'trunk/terminal.ts', referrers: ['trunk/link.ts'] },
  { surface: 'TrunkTerminalTable.close', module: 'trunk/terminal.ts', referrers: ['trunk/link.ts'] },
  // Catalogue mutation (catalogue.ts): the reducer lives in the owner; the
  // standalone staging factory has no production referrer.
  { surface: 'createTrunkCatalogueReducer', module: 'trunk/catalogue.ts', referrers: ['trunk/catalogue.ts', 'trunk/link.ts'] },
  { surface: 'createTrunkCatalogueStaging', module: 'trunk/catalogue.ts', referrers: [] },
  { surface: 'TrunkCatalogueStaging.stage', module: 'trunk/catalogue.ts', referrers: [] },
  { surface: 'TrunkCatalogueStaging.retire', module: 'trunk/catalogue.ts', referrers: [] },
  { surface: 'TrunkCatalogueStaging.reset', module: 'trunk/catalogue.ts', referrers: [] },
  // Credit mutation (credit.ts): no production lane wiring exists yet.
  { surface: 'createTrunkCreditLane', module: 'trunk/credit.ts', referrers: [] },
  { surface: 'TrunkCreditLane.push', module: 'trunk/credit.ts', referrers: [] },
  { surface: 'TrunkCreditLane.pull', module: 'trunk/credit.ts', referrers: [] },
  { surface: 'TrunkCreditLane.applyCredit', module: 'trunk/credit.ts', referrers: [] },
  { surface: 'TrunkCreditLane.reconnect', module: 'trunk/credit.ts', referrers: [] },
  // Authority staging and activation (state-sync.ts): owner-wired, except the
  // standalone gate and the pure image builder, which no production module
  // calls yet — both pinned empty rather than implicitly trusted.
  { surface: 'createTrunkAuthorityStaging', module: 'trunk/state-sync.ts', referrers: ['trunk/link.ts'] },
  { surface: 'TrunkAuthorityStaging.stage', module: 'trunk/state-sync.ts', referrers: ['trunk/link.ts'] },
  { surface: 'TrunkAuthorityStaging.reset', module: 'trunk/state-sync.ts', referrers: ['trunk/link.ts'] },
  { surface: 'buildTrunkAuthorityImage', module: 'trunk/state-sync.ts', referrers: [] },
  { surface: 'createTrunkActivationGate', module: 'trunk/state-sync.ts', referrers: [] },
  { surface: 'TrunkActivationGate.arm', module: 'trunk/state-sync.ts', referrers: [] },
  { surface: 'TrunkActivationGate.activate', module: 'trunk/state-sync.ts', referrers: [] },
  { surface: 'TrunkActivationGate.reset', module: 'trunk/state-sync.ts', referrers: [] },
];

/** §4.2/§7.2: the operations a lane or a surface may drive, reviewed. */
const OPERATIONS_SURFACE = [
  'bindTerminal', 'closeTerminal', 'dispatchOutbound', 'openTerminal', 'reopenTerminal',
  'translateResume',
];

/**
 * §8/M5: the owner surface pinned independently of the production interface —
 * this literal table is the expectation, and both the `TrunkLinkOwner`
 * interface declaration and the live owner object (either hop role, active
 * or refreshing) must match it. Adding an accessor to the interface and the
 * implementation together therefore still fails here.
 */
const OWNER_SURFACE = [
  'admittedOutbound', 'applyCredit', 'assertActive', 'attachCatalogue', 'attachment',
  'authorizedNodes', 'beginGeneration', 'bindTerminal', 'binding', 'bindingForSid',
  'catalogueSlice', 'catalogueSliceFor', 'closeTerminal', 'creditLedger', 'deadlineAt',
  'dispatchInbound', 'dispatchOutbound', 'expireIfDue', 'generation', 'instanceNonce',
  'instanceStatus', 'isNodeAuthorized', 'issueCapability', 'lifecycleToken', 'openTerminal',
  'operations', 'phase', 'propagationAck', 'propagationFence', 'reopenTerminal', 'role',
  'settleOutbound', 'snapshot', 'syncGeneration', 'terminate', 'termination', 'translateResume',
  'transport', 'watching',
];

/** §1.2: the members of an owner-issued capability, pinned exactly. */
const CAPABILITY_SURFACE = [
  'assertActive', 'assertOpen', 'attachment', 'direction', 'generation',
  'isNodeAuthorized', 'peek', 'purpose', 'snapshot',
];

/** §4.1: the members of a terminal binding handle, pinned exactly. */
const HANDLE_SURFACE = [
  'ch', 'channel', 'generation', 'isCurrent', 'nodeId', 'sid', 'state',
];

/** §4.3: the members of the attached catalogue receiver surface, pinned exactly. */
const CATALOGUE_SURFACE = ['reset', 'retire', 'slice', 'sliceFor', 'stage'];

const SOURCE_OPTIONS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  strict: true,
  skipLibCheck: true,
  noEmit: true,
  types: [],
};

const parse = (path: string): ts.SourceFile => ts.createSourceFile(
  path, readFileSync(path, 'utf8'), ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS,
);

/** Module specifiers this module imports or re-exports, resolved relatively. */
const relativeImports = (file: ts.SourceFile): string[] => file.statements.flatMap((statement) => {
  if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) return [];
  const specifier = statement.moduleSpecifier;
  if (specifier === undefined || !ts.isStringLiteral(specifier)) return [];
  return specifier.text.startsWith('.') ? [specifier.text] : [];
});

const resolveModule = (from: string, specifier: string): string =>
  relative(SRC, join(dirname(join(SRC, from)), specifier).replace(/\.js$/, '.ts'));

/** §8: the transitive import closure of the entry points, from the syntax tree. */
const closureFrom = (entries: readonly string[]): string[] => {
  const seen = new Set<string>();
  const pending = [...entries];
  while (pending.length > 0) {
    const next = pending.shift() as string;
    if (seen.has(next)) continue;
    seen.add(next);
    for (const specifier of relativeImports(parse(join(SRC, next)))) {
      pending.push(resolveModule(next, specifier));
    }
  }
  return [...seen].sort();
};

/** Every .ts file under a directory, recursively, sorted by path. */
const srcFilesUnder = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
  .flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return srcFilesUnder(path);
    return entry.isFile() && entry.name.endsWith('.ts') ? [path] : [];
  })
  .sort();

/** The names one import or re-export clause binds: '*', 'default', or named. */
const importedNames = (statement: ts.ImportDeclaration | ts.ExportDeclaration): string[] => {
  if (ts.isExportDeclaration(statement)) {
    if (statement.exportClause === undefined) return ['*'];
    if (ts.isNamespaceExport(statement.exportClause)) return ['*'];
    return statement.exportClause.elements.map((element) => element.propertyName?.text ?? element.name.text);
  }
  const clause = statement.importClause;
  if (clause === undefined) return ['<side-effect>'];
  const names: string[] = [];
  if (clause.name !== undefined) names.push('default');
  if (clause.namedBindings !== undefined) {
    if (ts.isNamespaceImport(clause.namedBindings)) names.push('*');
    else names.push(...clause.namedBindings.elements.map(
      (element) => element.propertyName?.text ?? element.name.text,
    ));
  }
  return names;
};

/**
 * §8: the consumer inventory — every file under src/ outside trunk/ that
 * imports or re-exports a trunk module, from the syntax trees. This is the
 * reverse edge of the dependency closure: a module the trunk never imports
 * is invisible to the closure, so consumption is enumerated from the
 * consumers' own imports instead.
 */
const trunkConsumers = (): string[] => {
  const lines: string[] = [];
  for (const file of srcFilesUnder(SRC)) {
    const relativeFile = relative(SRC, file);
    if (relativeFile.startsWith('trunk/')) continue;
    for (const statement of parse(file).statements) {
      if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
      const specifier = statement.moduleSpecifier;
      if (specifier === undefined || !ts.isStringLiteral(specifier)) continue;
      if (!specifier.text.startsWith('.')) continue;
      const target = resolveModule(relativeFile, specifier.text);
      if (!target.startsWith('trunk/')) continue;
      for (const name of importedNames(statement)) lines.push(`${relativeFile} -> ${target}#${name}`);
    }
  }
  return lines.sort();
};

/** Every name a module exports, read from its declaration and export clauses. */
const exportsOf = (file: ts.SourceFile): string[] => {
  const names = new Set<string>();
  const named = (
    node: ts.FunctionDeclaration | ts.ClassDeclaration | ts.InterfaceDeclaration
    | ts.TypeAliasDeclaration | ts.EnumDeclaration,
  ): void => {
    if (node.name !== undefined) names.add(node.name.text);
  };
  for (const statement of file.statements) {
    const modifiers = ts.getModifiers(statement as ts.HasModifiers) ?? [];
    const exported = modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
    if (exported) {
      if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name)) names.add(declaration.name.text);
        }
      } else if (
        ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)
        || ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)
        || ts.isEnumDeclaration(statement)
      ) named(statement);
    }
    if (ts.isExportDeclaration(statement)) {
      if (statement.exportClause === undefined) names.add('*');
      else if (ts.isNamedExports(statement.exportClause)) {
        for (const element of statement.exportClause.elements) names.add(element.name.text);
      } else names.add('default');
    }
  }
  return [...names].sort();
};

/**
 * §8: the public surface of a module, with `export *` expanded to the names of
 * the module it re-exports, so a re-exported module cannot grow an unpinned
 * entry point through the index.
 */
const publicSurface = (module: string, seen = new Set<string>()): string[] => {
  if (seen.has(module)) return [];
  seen.add(module);
  const file = parse(join(SRC, module));
  const names = new Set(exportsOf(file).filter((name) => name !== '*'));
  for (const statement of file.statements) {
    if (!ts.isExportDeclaration(statement) || statement.exportClause !== undefined) continue;
    const specifier = statement.moduleSpecifier;
    if (specifier === undefined || !ts.isStringLiteral(specifier)) continue;
    for (const name of publicSurface(resolveModule(module, specifier.text), seen)) names.add(name);
  }
  return [...names].sort();
};

const program = ts.createProgram(
  OPERATIONAL_CLOSURE.map((module) => join(SRC, module)),
  SOURCE_OPTIONS,
);
const checker = program.getTypeChecker();

const sourceOf = (module: string): ts.SourceFile => {
  const file = program.getSourceFile(join(SRC, module));
  if (file === undefined) throw new Error(`module not in the operational closure: ${module}`);
  return file;
};

/** The declaration symbol of one reviewed mutator, resolved by name. */
const mutatorSymbol = (entry: MutatorEntry): ts.Symbol => {
  const [head, member] = entry.surface.split('.');
  const file = sourceOf(entry.module);
  if (member !== undefined) {
    for (const statement of file.statements) {
      if (!ts.isInterfaceDeclaration(statement) || statement.name.text !== head) continue;
      for (const node of statement.members) {
        if (node.name === undefined || node.name.getText(file) !== member) continue;
        const symbol = checker.getSymbolAtLocation(node.name);
        if (symbol !== undefined) return symbol;
      }
    }
    throw new Error(`unresolved mutator: ${entry.module}#${entry.surface}`);
  }
  let found: ts.Symbol | undefined;
  const visit = (node: ts.Node): void => {
    if (found !== undefined) return;
    const name = ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node)
      ? node.name
      : undefined;
    if (name !== undefined && ts.isIdentifier(name) && name.text === head) {
      found = checker.getSymbolAtLocation(name);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  if (found === undefined) throw new Error(`unresolved mutator: ${entry.module}#${entry.surface}`);
  return found;
};

/**
 * §8: the files that reference each mutator declaration symbol, excluding the
 * declarations themselves, resolved in one pass over the closure — every
 * identifier is resolved once and matched against the whole classified set.
 */
const mutatorReferrers = (entries: readonly MutatorEntry[]): {
  readonly surface: string;
  readonly referrers: string[];
}[] => {
  const declaredName = (node: ts.Node): ts.Node | undefined => {
    if (ts.isMethodSignature(node) || ts.isVariableDeclaration(node)
      || ts.isFunctionDeclaration(node)) return node.name;
    return undefined;
  };
  const bySymbol = new Map<ts.Symbol, MutatorEntry>();
  const declaredNames = new Map<ts.Symbol, Set<ts.Node>>();
  const found = new Map<MutatorEntry, Set<string>>();
  for (const entry of entries) {
    const symbol = mutatorSymbol(entry);
    bySymbol.set(symbol, entry);
    found.set(entry, new Set());
    const names = new Set<ts.Node>();
    for (const declaration of symbol.declarations ?? []) {
      const name = declaredName(declaration);
      if (name !== undefined) names.add(name);
    }
    declaredNames.set(symbol, names);
  }
  for (const module of OPERATIONAL_CLOSURE) {
    const file = sourceOf(module);
    const fileName = relative(SRC, file.fileName);
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node)) {
        const candidate = checker.getSymbolAtLocation(node);
        if (candidate !== undefined) {
          const resolved = (candidate.flags & ts.SymbolFlags.Alias) !== 0
            ? checker.getAliasedSymbol(candidate)
            : candidate;
          const entry = bySymbol.get(resolved);
          if (entry !== undefined && !declaredNames.get(resolved)?.has(node)) {
            found.get(entry)?.add(fileName);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return entries.map((entry) => ({
    surface: `${entry.module}#${entry.surface}`,
    referrers: [...(found.get(entry) as Set<string>)].sort(),
  }));
};

/** The member names an interface declares, in source order. */
const interfaceMembers = (module: string, name: string): string[] => {
  const file = parse(join(SRC, module));
  for (const statement of file.statements) {
    if (ts.isInterfaceDeclaration(statement) && statement.name.text === name) {
      return statement.members
        .map((member) => (member.name === undefined ? '' : member.name.getText(file)))
        .filter((member) => member !== '')
        .sort();
    }
  }
  throw new Error(`no interface ${name} in ${module}`);
};

/** The keys of a reviewed `Pick<Owner, 'a' | 'b'>` operation alias. */
const pickKeys = (module: string, name: string): string[] => {
  const file = parse(join(SRC, module));
  const literals = (node: ts.TypeNode): string[] => {
    if (ts.isLiteralTypeNode(node) && ts.isStringLiteral(node.literal)) return [node.literal.text];
    if (ts.isUnionTypeNode(node)) return node.types.flatMap(literals);
    return [];
  };
  for (const statement of file.statements) {
    if (!ts.isTypeAliasDeclaration(statement) || statement.name.text !== name) continue;
    const type = statement.type;
    if (!ts.isTypeReferenceNode(type) || type.typeArguments === undefined) continue;
    return type.typeArguments.flatMap(literals).sort();
  }
  throw new Error(`no Pick alias ${name} in ${module}`);
};

const ownKeys = (value: object): string[] => Reflect.ownKeys(value).map((key) => String(key)).sort();

const nodeOwner = (): { model: TraceModel; link: ReturnType<typeof createTrunkTestLink>; clock: { t: number } } => {
  const clock = { t: 1_000_000 };
  const link = createTrunkTestLink({
    attachment: TRUNK_TEST_ATTACHMENT, authorizedNodes: ['node-1', 'node-2'], role: 'node',
    now: () => clock.t, deadlineMs: 15_000,
  });
  return { link, clock, model: createTraceModel(link, 'node') };
};

describe('RM-C §8 operational source inventory', () => {
  it('closes the operational dependency inventory from the trunk entry points', () => {
    const closure = closureFrom(ENTRY_POINTS);
    expect(closure).toEqual([...OPERATIONAL_CLOSURE]);
    // The closure is not a directory scan: it starts at the entry points and
    // reaches every trunk module through imports alone.
    expect(closure.filter((module) => module.startsWith('trunk/'))).toEqual(
      TRUNK_MODULES.map((module) => `trunk/${module}`),
    );
    // An orphan module inside trunk/ is in neither inventory above: the
    // directory itself is enumerated, so a new file fails until reviewed.
    expect(readdirSync(TRUNK).filter((name) => name.endsWith('.ts')).sort()).toEqual(
      [...TRUNK_MODULES],
    );
  });

  it('pins every production consumer of the trunk surface to the entry points', () => {
    const consumers = trunkConsumers();
    expect(consumers).toEqual([...PINNED_CONSUMERS]);
    // Independent of the table: no consumer may reach a trunk-internal
    // module directly, whatever the table says.
    for (const line of consumers) {
      const target = (line.split(' -> ')[1] as string).split('#')[0] as string;
      expect([...ENTRY_POINTS], line).toContain(target);
    }
  });

  it('enumerates exactly the trunk modules and exports no unreviewed surface', () => {
    for (const [name, expected] of Object.entries(INVENTORY)) {
      expect(exportsOf(parse(join(TRUNK, name))).join(' '), name).toBe(expected);
    }
    // The index re-exports the reviewed modules and names nothing else.
    const reexported = new Set<string>(['TRUNK_TERM_IN_MAX_RAW_BYTES']);
    for (const module of Object.keys(INVENTORY)) {
      for (const name of exportsOf(parse(join(TRUNK, module)))) reexported.add(name);
    }
    expect(publicSurface('trunk/index.ts')).toEqual([...reexported].sort());
  });

  it('references every classified generation-scoped mutator from its authorized callers alone', () => {
    const resolved = mutatorReferrers(MUTATORS);
    expect(resolved).toEqual(MUTATORS.map((entry) => ({
      surface: `${entry.module}#${entry.surface}`,
      referrers: [...entry.referrers],
    })));
  });

  it('exposes the reviewed surface unchanged while active and refreshing', () => {
    const { link, model, clock } = nodeOwner();
    const step = (fn: () => void): void => {
      model.clock = clock.t;
      fn();
      assertTraceInvariants(model);
      clock.t += 20;
    };
    runTraceSteps(model, nodeHandshakeSteps(model), step);
    expect(model.phase).toBe('ACTIVE');

    const ownerActive = ownKeys(link);
    const operationsActive = ownKeys(link.operations());
    // §8/M5: the literal table is the expectation — the production interface
    // declaration and the live node-hop object must both match it exactly.
    expect(interfaceMembers('trunk/link.ts', 'TrunkLinkOwner')).toEqual(OWNER_SURFACE);
    expect(ownerActive).toEqual(OWNER_SURFACE);
    expect(operationsActive).toEqual(OPERATIONS_SURFACE);
    expect(pickKeys('trunk/link.ts', 'TrunkLinkOperations')).toEqual(OPERATIONS_SURFACE);
    expect(Object.isFrozen(link)).toBe(true);
    expect(Object.isFrozen(link.operations())).toBe(true);
    // The internal mutators and standalone factories are not owner members:
    // no reviewed factory surface is reachable here. (Method names such as
    // `applyCredit` are owner operations by design and are pinned by the
    // literal surface comparison above, not by absence.)
    for (const entry of MUTATORS) {
      if (entry.surface.includes('.')) continue;
      expect(ownerActive).not.toContain(entry.surface);
      expect(operationsActive).not.toContain(entry.surface);
    }
    expect(ownerActive).not.toContain('reset');

    // §7.2: an authority refresh is the other live phase of the same owner —
    // it rebinds nothing and exposes no additional operation.
    const begin = nodeRefreshSteps(model)[0] as TraceStep;
    step(begin.run);
    expect(model.phase).toBe('REFRESHING');
    expect(model.authorityPending).toBe(true);
    expect(ownKeys(link)).toEqual(ownerActive);
    expect(ownKeys(link.operations())).toEqual(operationsActive);

    // The one generation transition is the authenticated lifecycle entry.
    expect(() => link.beginGeneration(2, link.lifecycleToken())).not.toThrow();
  });

  it('exposes the same literal surface on the app hop and pins its returned capabilities', () => {
    const clock = { t: 1_000_000 };
    const authority = { revision: 0 };
    const link = createTrunkTestLink({
      attachment: TRUNK_TEST_ATTACHMENT, authorizedNodes: ['node-1', 'node-2'], role: 'app',
      now: () => clock.t, deadlineMs: 15_000, currentAuthorityRevision: () => authority.revision,
    });
    const model: TraceModel = createTraceModel(link, 'app');
    const step = (fn: () => void): void => {
      model.clock = clock.t;
      fn();
      assertTraceInvariants(model);
      clock.t += 20;
    };
    runTraceSteps(model, appHandshakeSteps(model, authority), step);
    expect(model.phase).toBe('ACTIVE');

    // §8/M5: both hop roles expose exactly the literal owner surface; the
    // app role additionally hands out the catalogue receiver surface.
    expect(ownKeys(link)).toEqual(OWNER_SURFACE);
    expect(ownKeys(link.operations())).toEqual(OPERATIONS_SURFACE);
    expect(Object.isFrozen(link)).toBe(true);
    expect(Object.isFrozen(link.operations())).toBe(true);
    const surface = link.attachCatalogue({ nodeId: 'node-1' });
    expect(ownKeys(surface)).toEqual(CATALOGUE_SURFACE);

    // §1.2: an issued capability carries exactly the reviewed members.
    const capability = link.issueCapability({ purpose: 'inventory', direction: 'app-to-node' });
    expect(ownKeys(capability)).toEqual(CAPABILITY_SURFACE);
    expect(Object.isFrozen(capability)).toBe(true);

    // §4.1: the handle a resume translation returns is pinned member for member.
    const translated = link.translateResume(terminalCapFor(link), {
      sid: 'sess-2', nodeId: 'node-1', ch: 2, mode: 'observe', afterSeq: 0,
      receivedSegBytes: 0, cols: 80, rows: 24, epoch: 1, lastAckedInSeq: 0,
      generation: 1, incarnation: 1,
    });
    if (!translated.ok) throw new Error(`expected resume translation: ${translated.code}`);
    expect(ownKeys(translated.handle)).toEqual(HANDLE_SURFACE);
    expect(Object.isFrozen(translated.handle)).toBe(true);
  });

  it('pins the node-hop capability and terminal handle members', () => {
    const { link, model, clock } = nodeOwner();
    const step = (fn: () => void): void => {
      model.clock = clock.t;
      fn();
      assertTraceInvariants(model);
      clock.t += 20;
    };
    runTraceSteps(model, nodeHandshakeSteps(model), step);
    expect(model.phase).toBe('ACTIVE');
    expect(ownKeys(link)).toEqual(OWNER_SURFACE);

    const capability = link.issueCapability({ purpose: 'inventory', direction: 'node-to-app' });
    expect(ownKeys(capability)).toEqual(CAPABILITY_SURFACE);
    expect(Object.isFrozen(capability)).toBe(true);

    const bound = link.bindTerminal(terminalCapFor(link), {
      attachment: TRUNK_TEST_ATTACHMENT, sid: 'sess-2', nodeId: 'node-1', ch: 2,
    });
    if (!bound.ok) throw new Error(`expected allocation: ${bound.code}`);
    expect(ownKeys(bound.handle)).toEqual(HANDLE_SURFACE);
    expect(Object.isFrozen(bound.handle)).toBe(true);
  });
});
