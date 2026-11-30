# MCP native wire API (since 0.4.0)

The frozen root API report remains unchanged. These optional transport leaves
are qualified through installed public-subpath imports and SDK transport tests.

| Public subpath | Public symbols |
| --- | --- |
| transport/tool-schemas | compileMcpToolSchemas, CompiledMcpToolSchemas, McpToolValidationLimits, McpToolDiagnostic, McpToolValidation |
| transport/bridge | registerMcpWireTools, McpWireRunner, McpWireBridgeOptions, McpWireFailure; existing BridgeTool/BridgeRunner remain explicit application mode |
| transport/result-codec | validateMcpWireResult; existing encodeToolResult and decodeToolResult |
| registry | CompiledToolResolution now includes readonly inputSchema: unknown from the frozen digest-bound manifest |

```ts
compileMcpToolSchemas(tools: readonly Tool[], limits: McpToolValidationLimits): CompiledMcpToolSchemas;
interface CompiledMcpToolSchemas {
  validate(name: string, args: unknown): McpToolValidation;
}
type McpToolValidation =
  | { readonly valid: true; readonly data: Record<string, unknown> }
  | { readonly valid: false; readonly diagnostics: readonly McpToolDiagnostic[] };
interface McpToolDiagnostic { readonly path: string; readonly message: string }
interface McpToolValidationLimits {
  readonly maxSchemaBytes: number;
  readonly maxSchemaDepth: number;
  readonly maxRequestBytes: number;
  readonly maxArgumentBytes: number;
  readonly maxArgumentDepth: number;
  readonly maxResultBytes: number;
  readonly maxResultDepth: number;
}
interface McpWireRunner {
  run(name: string, args: Record<string, unknown>,
    callContext: Readonly<{
      signal: AbortSignal;
      meta?: Record<string, unknown>;
      headers?: unknown;
    }>): Promise<CallToolResult>;
}
type McpWireFailure =
  | { readonly kind: 'invalid-arguments'; readonly diagnostics: readonly McpToolDiagnostic[] }
  | { readonly kind: 'internal' };
interface McpWireBridgeOptions {
  readonly schemas: CompiledMcpToolSchemas;
  readonly limits: McpToolValidationLimits;
  formatFailure(name: string, failure: McpWireFailure): CallToolResult;
}
registerMcpWireTools(server: Server, tools: readonly Tool[], runner: McpWireRunner,
  options: McpWireBridgeOptions): void;
validateMcpWireResult(result: unknown, limits: McpToolValidationLimits): CallToolResult;
```

As of 0.4.3, the bridge passes a frozen call context with the original SDK
cancellation signal. When supplied, `meta` is the full `request.params._meta`
and `headers` is the transport's raw header record from `extra.requestInfo.headers`.
HTTP headers include any credentials sent in `authorization` or `cookie`.
The bridge forwards both carriers unverified. The host must verify any claims
it uses to authorize execution.

`Object.keys(callContext)` returns `['signal']`. The optional `meta` and
`headers` are non-enumerable own properties. Read them directly from
`callContext`. Object spread and `JSON.stringify` omit both.
