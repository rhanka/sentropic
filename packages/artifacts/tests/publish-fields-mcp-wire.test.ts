/**
 * Real MCP SDK wire-layer verification for publish fields and named refusals:
 * Client <-> InMemoryTransport <-> Server <-> registerMcpWireTools <->
 * compileMcpToolSchemas (Ajv draft-07) <-> createArtifactsAdapter.
 */
import { describe, expect, it } from 'vitest';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { StpConnectorContext } from '@sentropic/mcp-platform';
import { registerMcpWireTools } from '@sentropic/mcp-platform/transport/bridge';
import { decodeToolResult, encodeToolResult } from '@sentropic/mcp-platform/transport/result-codec';
import { compileMcpToolSchemas, type McpToolValidationLimits } from '@sentropic/mcp-platform/transport/tool-schemas';
import { createArtifactsAdapter, createArtifactsManifest } from '../src/mcp-core.js';
import { createTransportWorld } from './fixtures/transport-world.js';

const LIMITS: McpToolValidationLimits = {
  maxSchemaBytes: 2 ** 21,
  maxSchemaDepth: 128,
  maxRequestBytes: 2 ** 25,
  maxArgumentBytes: 2 ** 24,
  maxArgumentDepth: 64,
  maxResultBytes: 2 ** 25,
  maxResultDepth: 64,
};

describe('artifacts_publish on the real MCP wire layer (InMemoryTransport + registerMcpWireTools + compileMcpToolSchemas)', () => {
  it('publishes without mimeType and refuses files+edits naming edits over InMemoryTransport + registerMcpWireTools + compileMcpToolSchemas', async () => {
    const world = createTransportWorld(['alice'], 'scope-mcp-wire', { parity: true });
    const adapter = createArtifactsAdapter({
      profile: world.profile,
      app: world.app,
      createInvocation: () => world.invocation('alice'),
    });
    const manifest = createArtifactsManifest({ profile: world.profile });
    const tools: Tool[] = manifest.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema as Tool['inputSchema'],
      outputSchema: tool.outputSchema as Tool['outputSchema'],
    }));
    const schemas = compileMcpToolSchemas(tools, LIMITS);

    let adapterCalls = 0;
    const server = new Server({ name: 'artifacts-wire-test-host', version: '0.0.0' }, { capabilities: { tools: {} } });
    registerMcpWireTools(server, tools, {
      run: async (name, args) => {
        adapterCalls += 1;
        const ctx: StpConnectorContext = {
          requestId: `wire-req-${adapterCalls}`,
          auditId: `wire-audit-${adapterCalls}`,
          principal: { sub: 'alice' },
        } as StpConnectorContext;
        return encodeToolResult(await adapter.invokeTool({ capabilityRef: name, input: args, ctx }));
      },
    }, {
      schemas,
      limits: LIMITS,
      formatFailure: (_name, failure) => ({
        content: [{ type: 'text', text: JSON.stringify(failure) }],
        isError: true,
      }),
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'artifacts-wire-test-client', version: '0.0.0' });
    await client.connect(clientTransport);

    try {
      const ensureWire = await client.callTool({
        name: 'artifacts_ensure',
        arguments: { bindingName: 'wire-page', idempotencyKey: 'wire-ensure-1' },
      });
      expect(ensureWire.isError).not.toBe(true);
      const ensured = decodeToolResult(ensureWire);
      expect(ensured.ok).toBe(true);
      if (!ensured.ok) throw new Error('ensure failed');
      const artifactId = (ensured.output as { artifactId: string }).artifactId;

      // Publish call WITHOUT mimeType passes compileMcpToolSchemas().validate and publishes over InMemoryTransport:
      const publishWithoutMime = {
        artifactId,
        expectedCurrentReleaseId: null,
        idempotencyKey: 'wire-publish-omit-mime',
        files: [{ path: 'index.html', text: '<!doctype html><h1>Wire</h1>' }],
      };
      expect(schemas.validate('artifacts_publish', publishWithoutMime)).toMatchObject({ valid: true });
      const publishWire = await client.callTool({
        name: 'artifacts_publish',
        arguments: publishWithoutMime,
      });
      expect(publishWire.isError).not.toBe(true);
      const published = decodeToolResult(publishWire);
      expect(published.ok).toBe(true);
      if (!published.ok) throw new Error('publish failed');
      const releaseId = (published.output as { releaseId: string }).releaseId;
      const release = await world.publication.getRelease(releaseId);
      expect(release).toBeDefined();
      const parsedManifest = JSON.parse(release!.manifest) as { files: Array<{ path: string; mimeType: string }> };
      expect(parsedManifest.files).toEqual([
        expect.objectContaining({ path: 'index.html', mimeType: 'text/html' }),
      ]);

      // files and edits together pass the flat wire schema and are refused by the adapter with the field named:
      const secret = 'WIRE_SECRET_SENTINEL_42';
      const bothArgs = {
        artifactId,
        expectedCurrentReleaseId: releaseId,
        idempotencyKey: 'wire-publish-both',
        files: [{ path: 'index.html', text: secret }],
        edits: [{ path: 'index.html', oldStr: 'Wire', newStr: 'Updated' }],
      };
      expect(schemas.validate('artifacts_publish', bothArgs)).toMatchObject({ valid: true });
      const bothWire = await client.callTool({ name: 'artifacts_publish', arguments: bothArgs });
      expect(bothWire.isError).toBe(true);
      const bothDecoded = decodeToolResult(bothWire);
      expect(bothDecoded.ok).toBe(false);
      if (bothDecoded.ok) throw new Error('expected refusal for files+edits');
      expect(bothDecoded.error.code).toBe('invalid_request');
      expect(bothDecoded.error.details).toMatchObject({ field: 'edits' });
      expect(bothDecoded.error.message).toContain('edits');
      expect(bothDecoded.error.message.length).toBeLessThanOrEqual(200);
      expect(JSON.stringify(bothWire)).not.toContain(secret);

      // Unknown extension without mimeType passes wire validation and is refused naming files[0].mimeType:
      const unknownExtArgs = {
        artifactId,
        expectedCurrentReleaseId: releaseId,
        idempotencyKey: 'wire-publish-unknown-ext',
        files: [{ path: 'data.unknownext', text: secret }],
      };
      expect(schemas.validate('artifacts_publish', unknownExtArgs)).toMatchObject({ valid: true });
      const unknownExtWire = await client.callTool({ name: 'artifacts_publish', arguments: unknownExtArgs });
      expect(unknownExtWire.isError).toBe(true);
      const unknownExtDecoded = decodeToolResult(unknownExtWire);
      expect(unknownExtDecoded.ok).toBe(false);
      if (unknownExtDecoded.ok) throw new Error('expected refusal for unknown extension');
      expect(unknownExtDecoded.error.code).toBe('invalid_request');
      expect(unknownExtDecoded.error.details).toMatchObject({ field: 'files[0].mimeType' });
      expect(unknownExtDecoded.error.message).toContain('files[0].mimeType');
      expect(JSON.stringify(unknownExtWire)).not.toContain(secret);

      // The client sees safe diagnostics for calls refused before adapter dispatch.
      const callsBeforeWireRefusals = adapterCalls;
      const unknownName = 'UNDECLARED_ARGUMENT_SENTINEL';
      const tooDeep = Array.from({ length: LIMITS.maxArgumentDepth }).reduce<unknown>(value => [value], secret);
      const bridgeRefusedCases = [
        {
          field: 'files[0]', rule: 'Accepted arguments: path, mimeType, text, bytes',
          args: { ...publishWithoutMime, files: [{ path: 'index.html', text: 'x', [unknownName]: secret }] },
        },
        {
          field: 'profile', rule: 'contains a value that must be string or number or boolean or null',
          args: { ...publishWithoutMime, profile: { [unknownName]: [secret] } },
        },
        {
          tool: 'artifacts_set_access', field: 'action', rule: 'must be a value in the allowed list',
          args: { artifactId, action: secret, principalId: 'alice', idempotencyKey: 'wire-access' },
        },
        {
          field: 'artifactId', rule: 'is required',
          args: { expectedCurrentReleaseId: null, idempotencyKey: 'wire-k1', files: [{ path: 'index.html', text: secret }] },
        },
        {
          field: 'artifactId', rule: 'has the wrong format',
          args: { artifactId: `not-a-uuid-${secret}`, expectedCurrentReleaseId: null, idempotencyKey: 'wire-k2', files: [{ path: 'index.html', text: 'x' }] },
        },
        {
          field: 'arguments', rule: 'an argument that this tool does not accept. Accepted arguments: artifactId, idempotencyKey, files',
          args: { ...publishWithoutMime, [unknownName]: secret },
        },
        {
          field: 'files[0].mimeType', rule: 'must be a string',
          args: { ...publishWithoutMime, files: [{ path: 'index.html', mimeType: [secret], text: 'x' }] },
        },
        {
          field: 'title', rule: 'is too long',
          args: { ...publishWithoutMime, title: secret.repeat(8) },
        },
        {
          field: 'arguments', rule: 'exceed the size or depth limit',
          args: { ...publishWithoutMime, profile: { deep: tooDeep } },
        },
      ];
      for (const testCase of bridgeRefusedCases) {
        const wireRes = await client.callTool({ name: testCase.tool ?? 'artifacts_publish', arguments: testCase.args });
        expect(wireRes.isError, testCase.field).toBe(true);
        const [content] = wireRes.content as Array<{ text: string }>;
        expect.soft(JSON.parse(content.text).diagnostics, testCase.field)
          .toContainEqual({ path: testCase.field, message: expect.stringContaining(testCase.rule) });
        expect(JSON.stringify(wireRes), testCase.field).not.toMatch(new RegExp(`${secret}|${unknownName}`));
      }
      expect(adapterCalls).toBe(callsBeforeWireRefusals);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
