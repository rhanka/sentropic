export {
  createMcpServer,
  isMcpTransportResult,
  type CreateMcpServerOptions,
  type McpTransportResult,
  type McpServer
} from "./server.js";

export {
  H2A_CLI_MCP_TOOL_DESCRIPTORS,
  type McpToolDescriptor,
  type McpToolName,
  type McpToolUiMeta
} from "./tools.js";

export {
  type McpErrorResult,
  type McpToolResult
} from "./handlers.js";

export {
  H2A_MCP_READY_FILE_ENV,
  H2A_MCP_READY_KIND,
  H2A_MCP_READY_NONCE_ENV,
  runMcpStdio,
  type RunMcpStdioOptions
} from "./stdio.js";

export {
  buildH2aRunInvocation,
  executeH2aRun,
  executeH2aRunWithSpawn,
  handleH2aRun,
  recordMcpRunDelegation,
  H2A_RUN_API_VERSION,
  validateH2aRunRequest,
  type H2aRunExecutor,
  type H2aRunInvocation,
  type H2aRunRequest
} from "./agent-launch.js";

export {
  FOCUS_TEMPLATE_KINDS,
  handleH2aFocusBuild,
  handleH2aFocusBuildResult,
  handleH2aFocusCheck,
  handleH2aFocusSubmitBuild,
  handleH2aFocusTemplate,
  validateFocusBuildRequest,
  validateFocusBuildResultRequest,
  validateFocusCheckRequest,
  validateFocusSubmitBuildRequest,
  type FocusBuildRequest,
  type FocusBuildResult,
  type FocusBuildResultQuery,
  type FocusCheckRequest,
  type FocusCheckResult,
  type FocusRefusal,
  type FocusRendererIdentity,
  type FocusRendererStaleWarning,
  type FocusSubmitBuildRequest,
  type FocusTemplateKind,
  type FocusTemplateResult,
  type FocusVersionStatusProvider
} from "./focus.js";

export {
  FOCUS_RENDERER_STALE_CODE,
  FOCUS_RENDERER_STALE_HINT,
  appendFocusStaleWarningContent,
  evaluateFocusStaleWarning,
  extractFocusStaleWarning,
  readFocusRendererIdentity,
  readInstalledVersionStatus,
  type FocusRendererBackend,
  type FocusVersionStatus
} from "./focus-renderer-identity.js";

export {
  createFocusBuildManager,
  FocusBuildManager,
  type FocusBuildJobRecord,
  type FocusBuildJobResultResponse,
  type FocusBuildJobState,
  type FocusBuildManagerOptions,
  type FocusBuildSubmitResult,
  type FocusBuildWorkerOptions,
  type FocusPublishOutcomeSummary,
  type FocusPublishRequestSpec
} from "./focus-jobs.js";

export {
  SessionRegistry,
  type OpenSessionRequest,
  type SessionRegistryOptions
} from "./sessions.js";

export {
  NotificationDispatcher,
  type McpPushNotification,
  type NotificationSink
} from "./notifications.js";

export {
  createMcpTrace,
  getActiveMcpTrace,
  setActiveMcpTrace,
  TRACE_LINE_PREFIX,
  TRACE_DETAIL_ENV,
  type McpTrace,
  type McpTraceEvent,
  type McpTraceFields,
  type McpTraceOptions,
  type McpTraceRole,
  type McpTraceEventKind
} from "./phase-trace.js";

export {
  createDiagnosticWriter,
  diagnosticIsTTY,
  wrapDiagnosticStream,
  type DiagnosticRouteOptions
} from "./diagnostic-log.js";

export {
  createIdentityController,
  createIdentityWorkerGate,
  DEFAULT_IDENTITY_WORKER_CONCURRENCY,
  IDENTITY_WORKER_ENV,
  IDENTITY_WORKER_OFF_STATE,
  identityWorkerDisabled,
  forkIdentityWorker,
  MCP_IDENTITY_TIMEOUT_MS,
  type ActivationResult,
  type CreateIdentityControllerOptions,
  type IdentityFailureCode,
  type IdentityWorkerGate,
  type IdentityWorkerHandle,
  type IdentityWorkerRun,
  type McpIdentityController,
  type McpIdentityRequest,
  type McpIdentityStatus,
  type ResolvedIdentityMessage
} from "./identity-state.js";

export {
  FOCUS_DECISION_DOSSIER_V1_SHA256,
  loadUiRenderAssets,
  loadUiRenderAssetsSync,
  type LoadUiRenderAssetsOptions,
  type UiRenderAssets,
  type UiRenderCatalogDocument,
  type UiRenderCatalogEntry,
  type UiRenderSriDocument,
  type UiRenderVendorManifest
} from "./ui-render/assets.js";

export {
  createUiRenderValidator,
  createFocusPort,
  focusPathToPointer,
  createAjvStructure,
  normalizeEnvelopeInput,
  utf8ByteLength,
  ENVELOPE_LIMIT_BYTES,
  type AjvStructureOptions,
  type CreateUiRenderValidatorOptions,
  type FocusValidate,
  type FocusValidationIssue,
  type FocusValidationResult,
  type StructureIssue,
  type StructureValidator,
  type UiRenderValidator
} from "./ui-render/validation.js";

export {
  buildResourceHostConfig,
  serializeHostConfigScript,
  type UiResourceHostConfig
} from "./ui-render/watermark.js";

export {
  CATALOG_MIME_TYPE,
  PILOT_RESOURCE_DOMAIN,
  UI_MIME_TYPE,
  UnknownResourceError,
  type DiagnosticCode,
  type DiagnosticSource,
  type EngineSource,
  type IntentEvent,
  type McpReadResourceResult,
  type McpResourceContents,
  type McpResourceDescriptor,
  type SemanticFinding,
  type SemanticPort,
  type UiCspDeclaration,
  type UiExtensionCapability,
  type UiRenderCallContext,
  type UiRenderDiagnostic
} from "./ui-render/types.js";

export {
  negotiateUiExtension,
  serverUiExtensionCapability
} from "./ui-render/negotiation.js";

export {
  A2UI_CATALOG_RESOURCE_URI,
  UI_RENDER_RESOURCE_URI,
  createUiRenderResources,
  type CreateUiRenderResourcesOptions,
  type UiRenderResources
} from "./ui-render/resources.js";

export {
  createUiRenderModule,
  type CreateUiRenderModuleOptions,
  type UiRenderModule
} from "./ui-render/index.js";

export {
  DEFAULT_EXTERNAL_UI_SCHEMAS,
  findNonLocalSchemaRefs,
  findSchemaRefCycles,
  inlineExternalSchemaRefs,
  type NonLocalSchemaRef,
  type SchemaRefCycle
} from "./ui-render/schema-inline.js";

export {
  DEFAULT_MAX_TOOL_SCHEMA_BYTES,
  MCP_HOST_SCHEMA_PROFILES,
  lintMcpToolSchemas,
  type McpHostSchemaProfile,
  type McpSchemaLintOptions,
  type McpSchemaLintResult,
  type McpSchemaLintRule,
  type McpSchemaLintToolInput,
  type McpSchemaLintViolation
} from "./schema-lint.js";

export {
  H2A_TOOL_NAME_PREFIXES,
  UI_RENDER_UNSUPPORTED_HOSTS,
  isDocumentedUnprefixedToolName,
  isUiRenderToolName,
  toolsForHost
} from "./host-tools.js";

export {
  UI_RENDER_TOOL_NAMES,
  createUiRenderTools,
  type CreateUiRenderToolsOptions,
  type UiRenderIntentConsumer,
  type UiRenderTools
} from "./ui-render/tools.js";

export {
  fallbackContent,
  formatDiagnosticsSummary,
  truncateUtf8Bytes
} from "./ui-render/fallback.js";

export {
  UI_RENDER_REGISTRY_ENTRY,
  UI_RENDER_PROVIDER_ID,
  UI_RENDER_CONNECTOR_ID,
  UI_RENDER_MANIFEST_ASSET_PATH,
  UI_RENDER_MODES,
  uiRenderManifestAssetJson,
  uiRenderManifestAssetSha256,
  uiRenderProviderManifest,
  uiRenderToolNamesForMode,
  type UiRenderCapabilityResource,
  type UiRenderCapabilityTool,
  type UiRenderMode,
  type UiRenderProviderManifest
} from "./ui-render/registry-entry.js";
