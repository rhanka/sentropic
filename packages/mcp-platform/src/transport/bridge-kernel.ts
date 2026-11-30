import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema, ListToolsRequestSchema, McpError,
} from '@modelcontextprotocol/sdk/types.js';
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';

/** Per-request transport inputs. The host verifies any claims in the carriers. */
export interface BridgeCallContext {
  readonly signal: AbortSignal;
  readonly meta?: Record<string, unknown>;
  readonly headers?: unknown;
}

export interface BridgeKernel {
  readonly tools: readonly Tool[];
  unknownTool?(name: string): McpError;
  call(name: string, args: unknown, callContext: BridgeCallContext): Promise<CallToolResult>;
}

const publicMessages = new Map([
  [-32700, 'Parse error'], [-32600, 'Invalid Request'], [-32601, 'Method not found'],
  [-32602, 'Invalid params'], [-32603, 'Internal error'],
]);

/** Only the native runner's explicit SDK protocol channel crosses this boundary. */
export function safeMcpProtocolError(error: McpError): McpError {
  const code = publicMessages.has(error.code) ? error.code : -32603;
  const safe = new McpError(code, publicMessages.get(code)!);
  safe.message = publicMessages.get(code)!;
  return safe;
}

/** One public SDK handler-installation/dispatch seam for explicit result contracts. */
export function registerBridgeKernel(server: Server, kernel: BridgeKernel): void {
  const names = new Set(kernel.tools.map(tool => tool.name));
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...kernel.tools] }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    if (!names.has(request.params.name)) {
      throw kernel.unknownTool?.(request.params.name) ?? safeMcpProtocolError(new McpError(-32601, ''));
    }
    const callContext: BridgeCallContext = { signal: extra.signal };
    // Runners read carriers by name. Spreading or serializing the context still exposes only the signal.
    if (request.params._meta !== undefined) {
      Object.defineProperty(callContext, 'meta', { value: request.params._meta });
    }
    if (extra.requestInfo?.headers !== undefined) {
      Object.defineProperty(callContext, 'headers', { value: extra.requestInfo.headers });
    }
    return kernel.call(request.params.name, request.params.arguments ?? {}, Object.freeze(callContext));
  });
}
