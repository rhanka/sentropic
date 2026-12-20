import { describe, expect, it, vi } from 'vitest';
import {
  CloudCodeRuntimeClient,
  projectCloudCodeSchema,
} from '../../src/transport/cloud-code-runtime-client.js';
import { CLOUD_CODE_FETCH_AVAILABLE_MODELS_URL } from '../../src/enrollment/cloud-code.js';
import { CLOUD_CODE_STREAM_URL } from '../../src/transport/cloud-code-transport.js';

const context = {
  auth: {
    material: {
      type: 'account-transport' as const, provider: 'cloud-code' as const,
      accessToken: 'secret-cloud-token', accountId: 'cloud-account-1',
      metadata: {
        stableSessionId: 'stable-session-1', leaseId: 'lease-1',
        cloudaicompanionProject: 'project-1',
      },
    },
    descriptor: { sourceType: 'account-transport' as const, accountProviderId: 'cloud-code' as const },
  },
};

const streamResponse = () => new Response(new ReadableStream<Uint8Array>({
  start(controller) {
    const payload = {
      response: {
        candidates: [{ content: { parts: [
          { text: 'thinking', thought: true },
          { text: 'answer' },
          {
            thoughtSignature: 'cloud-signature',
            functionCall: { id: 'call-1', name: 'lookup', args: { id: 1 } },
          },
        ] } }],
        usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 4, totalTokenCount: 13 },
      },
    };
    controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`));
    controller.close();
  },
}), { status: 200, headers: { 'content-type': 'text/event-stream' } });

const maxTokensStreamResponse = () => new Response(new ReadableStream<Uint8Array>({
  start(controller) {
    const payload = {
      response: {
        candidates: [{
          content: { parts: [{ text: 'partial answer' }] },
          finishReason: 'MAX_TOKENS',
        }],
        usageMetadata: {
          promptTokenCount: 6, candidatesTokenCount: 8,
          thoughtsTokenCount: 3, totalTokenCount: 17,
        },
      },
    };
    controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`));
    controller.close();
  },
}), { status: 200, headers: { 'content-type': 'text/event-stream' } });

const defaultModelIds = [
  'gemini-3.5-flash',
  'gemini-3.5-flash-high',
  'gemini-3.1-flash-lite',
  'gemini-3.7-flash-tiered',
];

const catalogueResponse = (modelIds = defaultModelIds) => new Response(JSON.stringify({
  models: Object.fromEntries(modelIds.map((modelId) => [modelId, {}])),
  tieredModelIds: { flash: ['gemini-3.7-flash-tiered'], flashLite: [], pro: [] },
  defaultAgentModelId: 'gemini-3.7-flash-tiered',
  deprecatedModelIds: [],
}), { status: 200, headers: { 'content-type': 'application/json' } });

const createFetch = (modelIds = defaultModelIds) => vi.fn(async (
  url: string | URL | Request,
  _options?: RequestInit,
) => url.toString() === CLOUD_CODE_FETCH_AVAILABLE_MODELS_URL
  ? catalogueResponse(modelIds)
  : streamResponse());

const streamInit = (fetchFn: ReturnType<typeof createFetch>): RequestInit =>
  fetchFn.mock.calls.find(([url]) => url.toString() === CLOUD_CODE_STREAM_URL)?.[1] ?? {};

describe('Cloud Code runtime client', () => {
  it('preserves canonical system, image, tool and response events', async () => {
    const fetchFn = createFetch();
    const client = new CloudCodeRuntimeClient(fetchFn);

    const response = await client.generate({
      providerId: 'gemini', modelId: 'gemini-3.5-flash',
      messages: [
        { role: 'system', content: 'System' },
        { role: 'user', content: [
          { type: 'text', text: 'Inspect' },
          { type: 'image', mediaType: 'image/png', data: 'AA==' },
        ] },
      ],
      tools: [{ type: 'function', name: 'lookup', inputSchema: { type: 'object' } }],
      reasoning: { effort: 'high' },
    }, context);

    expect(response).toMatchObject({
      providerId: 'gemini', modelId: 'gemini-3.5-flash', text: 'answer',
      finishReason: 'tool_calls',
      toolCalls: [{
        providerCallId: 'call-1', name: 'lookup', arguments: { id: 1 },
        metadata: { thoughtSignature: 'cloud-signature' },
      }],
      usage: { inputTokens: 9, outputTokens: 4, totalTokens: 13 },
    });
    const init = streamInit(fetchFn);
    expect(init.headers).toMatchObject({ Authorization: 'Bearer secret-cloud-token' });
    expect(JSON.parse(String(init.body))).toMatchObject({
      project: 'project-1', model: 'gemini-3.5-flash-high',
      request: {
        systemInstruction: { parts: [{ text: 'System' }] },
        contents: [{ role: 'user', parts: [
          { text: 'Inspect' },
          { inlineData: { mimeType: 'image/png', data: 'AA==' } },
        ] }],
        tools: [{ functionDeclarations: [{ name: 'lookup', parameters: { type: 'object' } }] }],
        generationConfig: { thinkingConfig: { thinkingLevel: 'HIGH' } },
      },
    });
  });

  it('maps canonical response formats onto the Cloud Code generation config', async () => {
    const jsonObjectFetch = createFetch();
    await new CloudCodeRuntimeClient(jsonObjectFetch).generate({
      providerId: 'gemini', modelId: 'gemini-3.5-flash',
      messages: [{ role: 'user', content: 'return JSON' }],
      responseFormat: { type: 'json-object' },
    }, context);
    const jsonObjectConfig = JSON.parse(String(streamInit(jsonObjectFetch).body))
      .request.generationConfig;
    expect(jsonObjectConfig).toMatchObject({ responseMimeType: 'application/json' });
    expect(jsonObjectConfig).not.toHaveProperty('responseSchema');

    const jsonSchemaFetch = createFetch();
    const events = [];
    for await (const event of await new CloudCodeRuntimeClient(jsonSchemaFetch).stream({
      providerId: 'gemini', modelId: 'gemini-3.5-flash',
      messages: [{ role: 'user', content: 'return JSON' }],
      responseFormat: {
        type: 'json-schema', name: 'answer',
        schema: {
          type: 'object', additionalProperties: false,
          properties: { answer: { type: 'string', minLength: 1 } },
          required: ['answer'],
        },
      },
    }, context)) events.push(event);
    expect(JSON.parse(String(streamInit(jsonSchemaFetch).body))).toMatchObject({
      request: { generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'],
        },
      } },
    });
    expect(events).toContainEqual(expect.objectContaining({
      type: 'status', data: expect.objectContaining({
        metadata: expect.objectContaining({
          code: 'cloud-code-schema-projection-loss',
          droppedConstraints: expect.arrayContaining([
            'responseFormat.schema.properties.answer:minLength',
            'responseFormat.schema:additionalProperties',
          ]),
        }),
      }),
    }));

    const textFetch = createFetch();
    await new CloudCodeRuntimeClient(textFetch).generate({
      providerId: 'gemini', modelId: 'gemini-3.5-flash',
      messages: [{ role: 'user', content: 'return text' }],
      responseFormat: { type: 'text' },
    }, context);
    const textConfig = JSON.parse(String(streamInit(textFetch).body)).request.generationConfig;
    expect(textConfig).not.toHaveProperty('responseMimeType');
    expect(textConfig).not.toHaveProperty('responseSchema');
  });

  it('sends canonical tool results as Cloud Code function responses', async () => {
    const fetchFn = createFetch();
    const client = new CloudCodeRuntimeClient(fetchFn);

    await client.generate({
      providerId: 'gemini', modelId: 'gemini-3.1-flash-lite',
      messages: [{
        role: 'assistant', content: [],
        toolCalls: [{
          toolCallId: 'toolu_1', providerCallId: 'toolu_1', name: 'Bash',
          argumentsText: '{"command":"sleep 3"}', arguments: { command: 'sleep 3' },
          metadata: { thoughtSignature: 'cloud-signature' },
        }],
      }, {
        role: 'tool', content: 'completed',
        toolResult: {
          toolCallId: 'toolu_1', providerCallId: 'toolu_1', name: 'Bash',
          output: 'completed',
        },
      }],
    }, context);

    const init = streamInit(fetchFn);
    expect(JSON.parse(String(init.body))).toMatchObject({
      request: { contents: [{
        role: 'model', parts: [{
          thoughtSignature: 'cloud-signature',
          functionCall: { id: 'toolu_1', name: 'Bash', args: { command: 'sleep 3' } },
        }],
      }, {
        role: 'user', parts: [{
          functionResponse: {
            id: 'toolu_1', name: 'Bash', response: { output: 'completed' },
          },
        }],
      }] },
    });
  });

  it('maps the default Gemini 3.7 Flash model to its announced tiered wire id', async () => {
    const fetchFn = createFetch();
    const client = new CloudCodeRuntimeClient(fetchFn);

    const response = await client.generate({
      providerId: 'gemini', messages: [{ role: 'user', content: 'hello' }],
    }, context);

    const init = streamInit(fetchFn);
    expect(JSON.parse(String(init.body)).model).toBe('gemini-3.7-flash-tiered');
    expect(response.modelId).toBe('gemini-3.7-flash');
  });

  it('preserves a MAX_TOKENS terminal reason and thought-token usage', async () => {
    const fetchFn = vi.fn(async (url: string | URL | Request) =>
      url.toString() === CLOUD_CODE_FETCH_AVAILABLE_MODELS_URL
        ? catalogueResponse()
        : maxTokensStreamResponse());
    const client = new CloudCodeRuntimeClient(fetchFn);
    const request = {
      providerId: 'gemini' as const, modelId: 'gemini-3.5-flash' as const,
      messages: [{ role: 'user' as const, content: 'hello' }],
    };

    const events = [];
    for await (const event of await client.stream(request, context)) events.push(event);
    expect(events.at(-1)).toMatchObject({
      type: 'done', data: {
        finishReason: 'length', providerRawFinishReason: 'MAX_TOKENS',
        usage: { thoughtsTokenCount: 3 },
      },
    });

    expect(await client.generate(request, context)).toMatchObject({
      text: 'partial answer', finishReason: 'length',
      providerRawFinishReason: 'MAX_TOKENS',
      usage: { thoughtsTokenCount: 3 },
    });
  });

  it('surfaces Retry-After on a canonical error event', async () => {
    const client = new CloudCodeRuntimeClient(async (url) =>
      url.toString() === CLOUD_CODE_FETCH_AVAILABLE_MODELS_URL
        ? catalogueResponse()
        : new Response('rate limited', { status: 429, headers: { 'retry-after': '6' } }));
    const events = [];
    for await (const event of await client.stream({
      providerId: 'gemini', modelId: 'gemini-3.5-flash',
      messages: [{ role: 'user', content: 'hello' }],
    }, context)) events.push(event);

    expect(events).toEqual([{ type: 'error', data: expect.objectContaining({
      providerId: 'gemini', code: 'rate_limited', statusCode: 429,
      retryAfterMs: 6_000, retryable: true,
    }) }]);
  });

  it('projects Claude tool schemas onto the Cloud Code supported subset', async () => {
    const fetchFn = createFetch();
    const client = new CloudCodeRuntimeClient(fetchFn);

    await client.generate({
      providerId: 'gemini', modelId: 'gemini-3.1-flash-lite',
      messages: [{ role: 'user', content: 'hello' }],
      tools: [{
        type: 'function', name: 'agent', inputSchema: {
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          type: ['object', 'null'], additionalProperties: false,
          properties: {
            prompt: { type: 'string', minLength: 1 },
            limit: { type: 'integer', exclusiveMinimum: 0, const: 1 },
            mode: { oneOf: [
              { const: 'fast' },
              { type: 'string', pattern: '^[a-z]+$' },
            ] },
            mixed: { enum: ['fast', 2] },
          },
          required: ['prompt'],
        },
      }],
    }, context);

    const init = streamInit(fetchFn);
    const body = JSON.parse(String(init.body));
    expect(body.request.tools[0].functionDeclarations[0].parameters).toEqual({
      type: 'object', nullable: true,
      properties: {
        prompt: { type: 'string' },
        limit: { type: 'integer' },
        mode: { anyOf: [{ enum: ['fast'] }, { type: 'string' }] },
        mixed: {},
      },
      required: ['prompt'],
    });
    expect(JSON.stringify(body)).not.toContain('$schema');
    expect(JSON.stringify(body)).not.toContain('additionalProperties');
    expect(JSON.stringify(body)).not.toContain('exclusiveMinimum');
    expect(projectCloudCodeSchema({
      type: 'object', additionalProperties: false,
      properties: { value: { type: 'integer', exclusiveMinimum: 0 } },
      oneOf: [{ type: 'object' }, { type: 'null' }],
    }).droppedConstraints).toEqual([
      '$.properties.value:exclusiveMinimum',
      '$:additionalProperties', '$:oneOf->anyOf',
    ]);
  });

  it('caches the model catalogue for repeated streams in one account session', async () => {
    const fetchFn = createFetch();
    const client = new CloudCodeRuntimeClient(fetchFn);
    const request = {
      providerId: 'gemini' as const,
      modelId: 'gemini-3.5-flash' as const,
      messages: [{ role: 'user' as const, content: 'hello' }],
    };

    await client.generate(request, context);
    await client.generate(request, context);

    expect(fetchFn.mock.calls.filter(
      ([url]) => url.toString() === CLOUD_CODE_FETCH_AVAILABLE_MODELS_URL,
    )).toHaveLength(1);
    expect(fetchFn.mock.calls.filter(
      ([url]) => url.toString() === CLOUD_CODE_STREAM_URL,
    )).toHaveLength(2);
  });

  it('uses an announced effort-suffixed wire id', async () => {
    const fetchFn = createFetch(['gemini-3.6-flash-low', 'gemini-3.6-flash-tiered']);
    const client = new CloudCodeRuntimeClient(fetchFn);

    await client.generate({
      providerId: 'gemini', modelId: 'gemini-3.6-flash',
      messages: [{ role: 'user', content: 'hello' }],
      reasoning: { effort: 'low' },
    }, context);

    expect(JSON.parse(String(streamInit(fetchFn).body))).toMatchObject({
      model: 'gemini-3.6-flash-low',
      request: { generationConfig: { thinkingConfig: { thinkingLevel: 'LOW' } } },
    });
  });

  it('uses an announced argon effort-suffixed wire id', async () => {
    const fetchFn = createFetch(['gemini-4-argon-low', 'gemini-4-argon-medium', 'gemini-4-argon-high']);
    const client = new CloudCodeRuntimeClient(fetchFn);

    await client.generate({
      providerId: 'gemini', modelId: 'gemini-4-argon',
      messages: [{ role: 'user', content: 'hello' }],
      reasoning: { effort: 'low' },
    }, context);

    expect(JSON.parse(String(streamInit(fetchFn).body))).toMatchObject({
      model: 'gemini-4-argon-low',
      request: { generationConfig: { thinkingConfig: { thinkingLevel: 'LOW' } } },
    });
  });

  it('uses an announced carbon effort-suffixed wire id', async () => {
    const fetchFn = createFetch(['gemini-4-carbon-low', 'gemini-4-carbon-medium', 'gemini-4-carbon-high']);
    const client = new CloudCodeRuntimeClient(fetchFn);

    await client.generate({
      providerId: 'gemini', modelId: 'gemini-4-carbon',
      messages: [{ role: 'user', content: 'hello' }],
      reasoning: { effort: 'low' },
    }, context);

    expect(JSON.parse(String(streamInit(fetchFn).body))).toMatchObject({
      model: 'gemini-4-carbon-low',
      request: { generationConfig: { thinkingConfig: { thinkingLevel: 'LOW' } } },
    });
  });

  it('uses an announced neon effort-suffixed wire id', async () => {
    const fetchFn = createFetch(['gemini-4-neon-low', 'gemini-4-neon-medium', 'gemini-4-neon-high']);
    const client = new CloudCodeRuntimeClient(fetchFn);

    await client.generate({
      providerId: 'gemini', modelId: 'gemini-4-neon',
      messages: [{ role: 'user', content: 'hello' }],
      reasoning: { effort: 'high' },
    }, context);

    expect(JSON.parse(String(streamInit(fetchFn).body))).toMatchObject({
      model: 'gemini-4-neon-high',
      request: { generationConfig: { thinkingConfig: { thinkingLevel: 'HIGH' } } },
    });
  });

  it('sends neon xhigh to the announced xhigh wire id', async () => {
    // Owner mapping 2026-11-18: Neon and Hydrogen use xhigh for xhigh and
    // max. agy models lists gemini-4-neon-xhigh (Argon and Carbon have no
    // xhigh), so xhigh must reach the wire instead of clamping to high.
    const fetchFn = createFetch(['gemini-4-neon-low', 'gemini-4-neon-medium', 'gemini-4-neon-high', 'gemini-4-neon-xhigh']);
    const client = new CloudCodeRuntimeClient(fetchFn);

    await client.generate({
      providerId: 'gemini', modelId: 'gemini-4-neon',
      messages: [{ role: 'user', content: 'hello' }],
      reasoning: { effort: 'xhigh' },
    }, context);

    expect(JSON.parse(String(streamInit(fetchFn).body))).toMatchObject({
      model: 'gemini-4-neon-xhigh',
      request: { generationConfig: { thinkingConfig: { thinkingLevel: 'XHIGH' } } },
    });
  });

  it('sends hydrogen xhigh to the announced xhigh wire id', async () => {
    // Owner mapping 2026-11-18: Neon and Hydrogen use xhigh for xhigh and
    // max. agy models lists gemini-4-hydrogen-xhigh (Argon and Carbon have
    // no xhigh), so xhigh must reach the wire instead of clamping to high.
    const fetchFn = createFetch(['gemini-4-hydrogen-low', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh']);
    const client = new CloudCodeRuntimeClient(fetchFn);

    await client.generate({
      providerId: 'gemini', modelId: 'gemini-4-hydrogen',
      messages: [{ role: 'user', content: 'hello' }],
      reasoning: { effort: 'xhigh' },
    }, context);

    expect(JSON.parse(String(streamInit(fetchFn).body))).toMatchObject({
      model: 'gemini-4-hydrogen-xhigh',
      request: { generationConfig: { thinkingConfig: { thinkingLevel: 'XHIGH' } } },
    });
  });

  it.each(['gemini-4-helium', 'gemini-helium'] as const)(
    'maps %s efforts to the announced gemini-helium wire ids',
    async (modelId) => {
      // Account fetchAvailableModels catalogue (2026-12-19) lists
      // gemini-helium-low/-medium/-high/-xhigh (without the `4-` segment):
      // both canonical `gemini-4-helium` and alias `gemini-helium` reach
      // -medium and map xhigh/max to -xhigh, like Neon and Hydrogen.
      const catalogue = ['gemini-helium-low', 'gemini-helium-medium', 'gemini-helium-high', 'gemini-helium-xhigh'];
      for (const [effort, wire, level] of [
        ['low', 'gemini-helium-low', 'LOW'],
        ['medium', 'gemini-helium-medium', 'MEDIUM'],
        ['high', 'gemini-helium-high', 'HIGH'],
        ['xhigh', 'gemini-helium-xhigh', 'XHIGH'],
        ['max', 'gemini-helium-xhigh', 'XHIGH'],
      ] as const) {
        const fetchFn = createFetch(catalogue);
        await new CloudCodeRuntimeClient(fetchFn).generate({
          providerId: 'gemini', modelId,
          messages: [{ role: 'user', content: 'hello' }],
          reasoning: { effort },
        }, context);
        expect(JSON.parse(String(streamInit(fetchFn).body)), `${modelId}:${effort}`).toMatchObject({
          model: wire,
          request: { generationConfig: { thinkingConfig: { thinkingLevel: level } } },
        });
      }
    },
  );

  it('clamps argon xhigh to the announced high wire id', async () => {
    // Argon has no xhigh wire id (agy models, 2026-11-18): keep the
    // existing clamping to high for models without xhigh.
    const fetchFn = createFetch(['gemini-4-argon-low', 'gemini-4-argon-medium', 'gemini-4-argon-high']);
    const client = new CloudCodeRuntimeClient(fetchFn);

    await client.generate({
      providerId: 'gemini', modelId: 'gemini-4-argon',
      messages: [{ role: 'user', content: 'hello' }],
      reasoning: { effort: 'xhigh' },
    }, context);

    expect(JSON.parse(String(streamInit(fetchFn).body))).toMatchObject({
      model: 'gemini-4-argon-high',
      request: { generationConfig: { thinkingConfig: { thinkingLevel: 'HIGH' } } },
    });
  });

  it('clamps carbon xhigh to the announced high wire id', async () => {
    // Carbon has no xhigh wire id (agy models, 2026-11-18): keep the
    // existing clamping to high for models without xhigh.
    const fetchFn = createFetch(['gemini-4-carbon-low', 'gemini-4-carbon-medium', 'gemini-4-carbon-high']);
    const client = new CloudCodeRuntimeClient(fetchFn);

    await client.generate({
      providerId: 'gemini', modelId: 'gemini-4-carbon',
      messages: [{ role: 'user', content: 'hello' }],
      reasoning: { effort: 'xhigh' },
    }, context);

    expect(JSON.parse(String(streamInit(fetchFn).body))).toMatchObject({
      model: 'gemini-4-carbon-high',
      request: { generationConfig: { thinkingConfig: { thinkingLevel: 'HIGH' } } },
    });
  });

  it('maps hydrogen max to XHIGH (-xhigh) and low to LOW (-low)', async () => {
    const catalogue = ['gemini-4-hydrogen-low', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh'];
    const lowFetch = createFetch(catalogue);
    await new CloudCodeRuntimeClient(lowFetch).generate({
      providerId: 'gemini', modelId: 'gemini-4-hydrogen',
      messages: [{ role: 'user', content: 'hello' }],
      reasoning: { effort: 'low' },
    }, context);
    expect(JSON.parse(String(streamInit(lowFetch).body))).toMatchObject({
      model: 'gemini-4-hydrogen-low',
      request: { generationConfig: { thinkingConfig: { thinkingLevel: 'LOW' } } },
    });

    const maxFetch = createFetch(catalogue);
    await new CloudCodeRuntimeClient(maxFetch).generate({
      providerId: 'gemini', modelId: 'gemini-4-hydrogen',
      messages: [{ role: 'user', content: 'hello' }],
      reasoning: { effort: 'max' },
    }, context);
    expect(JSON.parse(String(streamInit(maxFetch).body))).toMatchObject({
      model: 'gemini-4-hydrogen-xhigh',
      request: { generationConfig: { thinkingConfig: { thinkingLevel: 'XHIGH' } } },
    });
  });

  it.each(['gemini-4-argon', 'gemini-4-carbon'] as const)(
    'maps %s low to LOW (-low) and clamps max to HIGH (-high)', async (modelId) => {
      const catalogue = [`${modelId}-low`, `${modelId}-medium`, `${modelId}-high`];
      const lowFetch = createFetch(catalogue);
      await new CloudCodeRuntimeClient(lowFetch).generate({
        providerId: 'gemini', modelId,
        messages: [{ role: 'user', content: 'hello' }],
        reasoning: { effort: 'low' },
      }, context);
      expect(JSON.parse(String(streamInit(lowFetch).body))).toMatchObject({
        model: `${modelId}-low`,
        request: { generationConfig: { thinkingConfig: { thinkingLevel: 'LOW' } } },
      });

      const maxFetch = createFetch(catalogue);
      await new CloudCodeRuntimeClient(maxFetch).generate({
        providerId: 'gemini', modelId,
        messages: [{ role: 'user', content: 'hello' }],
        reasoning: { effort: 'max' },
      }, context);
      expect(JSON.parse(String(streamInit(maxFetch).body))).toMatchObject({
        model: `${modelId}-high`,
        request: { generationConfig: { thinkingConfig: { thinkingLevel: 'HIGH' } } },
      });
    });

  it('uses an announced base wire id with the requested thinking level', async () => {
    const fetchFn = createFetch(['claude-sonnet-4-6']);
    const client = new CloudCodeRuntimeClient(fetchFn);

    await client.generate({
      providerId: 'gemini', modelId: 'claude-sonnet-4-6',
      messages: [{ role: 'user', content: 'hello' }],
      reasoning: { effort: 'low' },
    }, context);

    expect(JSON.parse(String(streamInit(fetchFn).body))).toMatchObject({
      model: 'claude-sonnet-4-6',
      request: { generationConfig: { thinkingConfig: { thinkingLevel: 'LOW' } } },
    });
  });

  it('falls back to an announced tiered wire id with the requested thinking level', async () => {
    const fetchFn = createFetch(['gemini-3.8-flash-tiered']);
    const client = new CloudCodeRuntimeClient(fetchFn);

    await client.generate({
      providerId: 'gemini', modelId: 'gemini-3.8-flash',
      messages: [{ role: 'user', content: 'hello' }],
      reasoning: { effort: 'low' },
    }, context);

    expect(JSON.parse(String(streamInit(fetchFn).body))).toMatchObject({
      model: 'gemini-3.8-flash-tiered',
      request: { generationConfig: { thinkingConfig: { thinkingLevel: 'LOW' } } },
    });
  });

  it('refuses an unavailable model before opening a stream', async () => {
    const fetchFn = createFetch(['gemini-3.8-flash-tiered']);
    const client = new CloudCodeRuntimeClient(fetchFn);

    await expect(client.generate({
      providerId: 'gemini', modelId: 'gemini-9.9-unknown',
      messages: [{ role: 'user', content: 'hello' }],
      reasoning: { effort: 'low' },
    }, context)).rejects.toThrow(
      "Cloud Code model gemini-9.9-unknown with effort low is not available in this account's catalogue",
    );
    expect(fetchFn.mock.calls.some(
      ([url]) => url.toString() === CLOUD_CODE_STREAM_URL,
    )).toBe(false);
  });
});
