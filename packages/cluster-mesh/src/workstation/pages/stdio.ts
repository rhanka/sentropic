// SPDX-License-Identifier: Apache-2.0

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type ListToolsResult,
} from '@modelcontextprotocol/sdk/types.js';
import type { Readable, Writable } from 'node:stream';
import { PagesError, type PagesClient } from './client.js';

export async function startPagesStdio(client: PagesClient, stdin?: Readable, stdout?: Writable): Promise<Server> {
  const server = new Server({ name: 'pages', version: '1.0.0' }, { capabilities: { tools: {} } });
  const transport = new StdioServerTransport(stdin, stdout);
  async function forward(method: 'tools/list' | 'tools/call', params: object | undefined, signal: AbortSignal) {
    try {
      return await client.rpc(method, params, signal);
    } catch (error) {
      throw new Error(error instanceof PagesError ? error.message : 'Pages request failed.');
    }
  }
  server.setRequestHandler(ListToolsRequestSchema, async (request, { signal }) =>
    await forward('tools/list', request.params, signal) as ListToolsResult);
  server.setRequestHandler(CallToolRequestSchema, async (request, { signal }) =>
    await forward('tools/call', request.params, signal) as CallToolResult);
  await server.connect(transport);
  // A piped client can exit while a request is in flight.
  (stdin ?? process.stdin).once('end', () => { void server.close(); });
  return server;
}
