import { PassThrough } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { expect, it, vi } from 'vitest';
import { registerMcpWireTools, type McpWireRunner } from '../src/transport/bridge.js';
import { compileMcpToolSchemas } from '../src/transport/tool-schemas.js';

const tools: Tool[] = [{
  name: 'probe',
  inputSchema: {
    type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false,
  },
}];
const limits = {
  maxSchemaBytes: 4096, maxSchemaDepth: 16, maxRequestBytes: 4096,
  maxArgumentBytes: 4096, maxArgumentDepth: 16, maxResultBytes: 4096, maxResultDepth: 16,
};

async function withWireClient(
  serverTransport: Transport, clientTransport: Transport, runner: McpWireRunner,
  exercise: (client: Client) => Promise<void>,
): Promise<void> {
  const server = new Server({ name: 'probe-host', version: '1' }, { capabilities: { tools: {} } });
  const client = new Client({ name: 'probe-client', version: '1' });
  registerMcpWireTools(server, tools, runner, {
    schemas: compileMcpToolSchemas(tools, limits), limits,
    formatFailure: () => ({ content: [], isError: true }),
  });
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    await exercise(client);
  } finally {
    await client.close();
    await server.close();
  }
}

it("BridgeKernel forwards params._meta['sentropic.h2a.mandate'] on stdio and HTTP and X-Sentropic-H2A-Mandate on HTTP through callContext", async () => {
  const run = vi.fn<McpWireRunner['run']>(async () => ({ content: [] }));
  const args = { query: 'fixture' };
  async function call(client: Client, meta?: Record<string, unknown>) {
    const result = await client.callTool({ name: 'probe', arguments: args, _meta: meta });
    expect(result).toEqual({ content: [] });
  }

  const stdioMeta = { 'sentropic.h2a.mandate': { id: 'stdio' }, 'example.trace': { parts: [1, 2] } };
  const toServer = new PassThrough();
  const toClient = new PassThrough();
  // Both peers use the SDK's newline framing on opposite ends of the same two streams.
  await withWireClient(new StdioServerTransport(toServer, toClient), new StdioServerTransport(toClient, toServer),
    { run }, client => call(client, stdioMeta));

  const httpMeta = { 'sentropic.h2a.mandate': { id: 'http' }, 'example.trace': { parts: [3, 4] } };
  const headerName = 'X-Sentropic-H2A-Mandate';
  const pairedHeader = Buffer.from('{"id":"http"}').toString('base64url');
  const loneHeader = Buffer.from('{"id":"header-only"}').toString('base64url');
  const headers = new Headers({ 'X-Probe-Trace': 'transport-test' });
  const http = new WebStandardStreamableHTTPServerTransport({
    enableJsonResponse: true, sessionIdGenerator: () => 'probe-session',
  });
  const httpClient = new StreamableHTTPClientTransport(new URL('http://probe.test/mcp'), {
    requestInit: { headers },
    fetch: (url, init) => http.handleRequest(new Request(url, init)),
  });
  await withWireClient(http, httpClient, { run }, async client => {
    await call(client, httpMeta);
    headers.set(headerName, pairedHeader);
    await call(client, httpMeta);
    headers.set(headerName, loneHeader);
    await call(client);
  });

  expect(run).toHaveBeenCalledTimes(4);
  for (const [name, toolArgs, context] of run.mock.calls) {
    expect(name).toBe('probe');
    expect(toolArgs).toEqual(args);
    expect(context.signal).toBeInstanceOf(AbortSignal);
  }
  const [stdio, httpMetaOnly, httpBoth, httpHeaderOnly] = run.mock.calls.map(([, , context]) => context);
  expect.soft(stdio).toHaveProperty('meta', stdioMeta);
  expect.soft(stdio).not.toHaveProperty('headers');
  expect.soft(httpMetaOnly).toHaveProperty('meta', httpMeta);
  expect.soft(httpMetaOnly).not.toHaveProperty(['headers', headerName.toLowerCase()]);
  expect.soft(Object.keys(httpBoth)).toEqual(['signal']);
  expect.soft(httpBoth).toHaveProperty('meta', httpMeta);
  expect.soft(httpBoth).toHaveProperty(['headers', headerName.toLowerCase()], pairedHeader);
  expect.soft(httpBoth).toHaveProperty(['headers', 'x-probe-trace'], 'transport-test');
  expect.soft(httpHeaderOnly).toHaveProperty(['headers', headerName.toLowerCase()], loneHeader);
  expect.soft(httpHeaderOnly).not.toHaveProperty('meta');
});
