import { describe, expect, it, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Shared mock setup — isolate stream normalization logic from all SDKs
// ---------------------------------------------------------------------------

vi.mock('../../src/services/settings', () => ({
  settingsService: {
    getAISettings: vi.fn().mockResolvedValue({
      defaultProviderId: 'openai',
      defaultModel: 'gpt-4.1-nano',
      concurrency: 1,
      publishingConcurrency: 1,
      processingInterval: 1000,
    }),
    get: vi.fn().mockResolvedValue(null),
  },
}));

vi.mock('../../src/services/provider-credentials', () => ({
  resolveProviderCredential: vi.fn().mockResolvedValue({
    providerId: 'openai',
    credential: 'test-key',
    source: 'environment',
  }),
}));

vi.mock('../../src/services/provider-connections', () => ({
  getAnthropicTransportMode: vi.fn().mockResolvedValue('token'),
  getOpenAITransportMode: vi.fn().mockResolvedValue('token'),
  resolveConnectedClaudeCodeTransport: vi.fn().mockResolvedValue(null),
  resolveConnectedCodexTransport: vi.fn().mockResolvedValue(null),
  resolveAntigravityFallbackTransport: vi.fn().mockResolvedValue(null),
}));

vi.mock('../../src/config/env', () => ({
  env: {
    ANTHROPIC_API_KEY: 'test-anthropic-key',
    OPENAI_API_KEY: 'test-openai-key',
    GEMINI_API_KEY: 'test-gemini-key',
    MISTRAL_API_KEY: 'test-mistral-key',
    COHERE_API_KEY: 'test-cohere-key',
    // BR-43 — GCP matrix rows need project/location so the pre-dispatch ADC
    // mint path runs (toMeshAuthInput) and buildGcpRuntimeRequest can build
    // the transport request. The actual mint is stubbed below (no live call).
    GOOGLE_CLOUD_PROJECT: 'test-gcp-project',
    GOOGLE_CLOUD_LOCATION: 'us-central1',
  },
}));

vi.mock('@anthropic-ai/sdk', () => ({
  default: vi.fn().mockImplementation(() => ({
    messages: { create: vi.fn(), stream: vi.fn() },
  })),
}));

vi.mock('cohere-ai', () => ({
  CohereClient: vi.fn().mockImplementation(() => ({
    v2: { chat: vi.fn(), chatStream: vi.fn() },
  })),
}));

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

import type { StreamEvent } from '../../src/services/llm-runtime';
import {
  __setGcpAdcMinter,
  __resetGcpTokenCache,
} from '../../src/services/providers/gcp-provider';

async function collectStreamEvents(generator: AsyncGenerator<StreamEvent>): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of generator) {
    events.push(event);
  }
  return events;
}

// ---------------------------------------------------------------------------
// Per-model fixture matrix
// ---------------------------------------------------------------------------

interface ToolCallExpectation {
  startCount: number;
  startName: string;
  startToolCallId?: string;
  startArgs?: string;
  deltaCount: number;
  deltas?: string[];
}

interface ReasoningExpectation {
  count: number;
  deltas: string[];
  contentCount?: number;
  contentDeltas?: string[];
  hasDone?: boolean;
}

interface StreamTestConfig {
  providerId: string;
  model: string;
  label: string;

  // Chat / content test
  chatEvents: unknown[];
  expectedContentCount: number;
  expectedContentDeltas: string[];

  // Tool call test — null means skip
  toolEvents: unknown[] | null;
  expectedTools: ToolCallExpectation | null;

  // Reasoning test — null means skip
  reasoningEvents: unknown[] | null;
  expectedReasoning: ReasoningExpectation | null;

  // Status test
  statusEvents: unknown[];
}

const STREAM_TEST_MATRIX: StreamTestConfig[] = [
  // -----------------------------------------------------------------------
  // Anthropic — Claude Sonnet
  // -----------------------------------------------------------------------
  {
    providerId: 'anthropic',
    model: 'claude-sonnet-5',
    label: 'Claude Sonnet',
    chatEvents: [
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hello' }, index: 0 },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: ' world' }, index: 0 },
      { type: 'message_stop' },
    ],
    expectedContentCount: 2,
    expectedContentDeltas: ['Hello', ' world'],
    toolEvents: [
      {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'tool_use', id: 'toolu_1', name: 'search' },
      },
      {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'input_json_delta', partial_json: '{"query":' },
      },
      {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'input_json_delta', partial_json: '"test"}' },
      },
      { type: 'message_stop' },
    ],
    expectedTools: {
      startCount: 1,
      startName: 'search',
      startToolCallId: 'claude_call_1',
      deltaCount: 2,
      deltas: ['{"query":', '"test"}'],
    },
    reasoningEvents: [
      { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'Sonnet thought' }, index: 0 },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Answer' }, index: 1 },
      { type: 'message_stop' },
    ],
    expectedReasoning: {
      count: 1,
      deltas: ['Sonnet thought'],
      contentCount: 1,
      contentDeltas: ['Answer'],
      hasDone: true,
    },
    statusEvents: [{ type: 'message_stop' }],
  },

  // -----------------------------------------------------------------------
  // Anthropic — Claude Fable
  // -----------------------------------------------------------------------
  {
    providerId: 'anthropic',
    model: 'claude-fable-5',
    label: 'Claude Fable',
    chatEvents: [
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hello' }, index: 0 },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: ' world' }, index: 0 },
      { type: 'message_stop' },
    ],
    expectedContentCount: 2,
    expectedContentDeltas: ['Hello', ' world'],
    toolEvents: [
      {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'tool_use', id: 'toolu_1', name: 'search' },
      },
      {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'input_json_delta', partial_json: '{"query":' },
      },
      {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'input_json_delta', partial_json: '"test"}' },
      },
      { type: 'message_stop' },
    ],
    expectedTools: {
      startCount: 1,
      startName: 'search',
      startToolCallId: 'claude_call_1',
      deltaCount: 2,
      deltas: ['{"query":', '"test"}'],
    },
    reasoningEvents: [
      { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'Fable thought' }, index: 0 },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Answer' }, index: 1 },
      { type: 'message_stop' },
    ],
    expectedReasoning: {
      count: 1,
      deltas: ['Fable thought'],
      contentCount: 1,
      contentDeltas: ['Answer'],
      hasDone: true,
    },
    statusEvents: [{ type: 'message_stop' }],
  },

  // -----------------------------------------------------------------------
  // Anthropic — Claude Opus 5 (default Opus, with reasoning)
  // -----------------------------------------------------------------------
  {
    providerId: 'anthropic',
    model: 'claude-opus-5',
    label: 'Claude Opus 5',
    chatEvents: [
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hello' }, index: 0 },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: ' world' }, index: 0 },
      { type: 'message_stop' },
    ],
    expectedContentCount: 2,
    expectedContentDeltas: ['Hello', ' world'],
    toolEvents: [
      {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'tool_use', id: 'toolu_1', name: 'search' },
      },
      {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'input_json_delta', partial_json: '{"query":' },
      },
      {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'input_json_delta', partial_json: '"test"}' },
      },
      { type: 'message_stop' },
    ],
    expectedTools: {
      startCount: 1,
      startName: 'search',
      startToolCallId: 'claude_call_1',
      deltaCount: 2,
      deltas: ['{"query":', '"test"}'],
    },
    reasoningEvents: [
      { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'Let me think...' }, index: 0 },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Answer' }, index: 1 },
      { type: 'message_stop' },
    ],
    expectedReasoning: {
      count: 1,
      deltas: ['Let me think...'],
    },
    statusEvents: [{ type: 'message_stop' }],
  },

  // -----------------------------------------------------------------------
  // Anthropic — Claude Opus 4.8 (superseded, still selectable)
  // -----------------------------------------------------------------------
  {
    providerId: 'anthropic',
    model: 'claude-opus-4-8',
    label: 'Claude Opus 4.8',
    chatEvents: [
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hello' }, index: 0 },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: ' world' }, index: 0 },
      { type: 'message_stop' },
    ],
    expectedContentCount: 2,
    expectedContentDeltas: ['Hello', ' world'],
    toolEvents: [
      {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'tool_use', id: 'toolu_1', name: 'search' },
      },
      {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'input_json_delta', partial_json: '{"query":' },
      },
      {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'input_json_delta', partial_json: '"test"}' },
      },
      { type: 'message_stop' },
    ],
    expectedTools: {
      startCount: 1,
      startName: 'search',
      startToolCallId: 'claude_call_1',
      deltaCount: 2,
      deltas: ['{"query":', '"test"}'],
    },
    reasoningEvents: [
      { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'Let me think...' }, index: 0 },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Answer' }, index: 1 },
      { type: 'message_stop' },
    ],
    expectedReasoning: {
      count: 1,
      deltas: ['Let me think...'],
    },
    statusEvents: [{ type: 'message_stop' }],
  },

  // -----------------------------------------------------------------------
  // Mistral — Magistral Medium
  // -----------------------------------------------------------------------
  {
    providerId: 'mistral',
    model: 'magistral-medium-2509',
    label: 'Magistral Medium',
    chatEvents: [
      { data: { choices: [{ delta: { content: 'Hello' } }] } },
      { data: { choices: [{ delta: { content: ' world' } }] } },
      { data: { choices: [{ delta: {}, finish_reason: 'stop' }] } },
    ],
    expectedContentCount: 2,
    expectedContentDeltas: ['Hello', ' world'],
    toolEvents: [
      {
        data: {
          choices: [{
            delta: {
              tool_calls: [{
                id: 'call_1',
                index: 0,
                function: { name: 'search', arguments: '{"q":' },
              }],
            },
          }],
        },
      },
      {
        data: {
          choices: [{
            delta: {
              tool_calls: [{
                id: 'call_1',
                index: 0,
                function: { arguments: '"test"}' },
              }],
            },
          }],
        },
      },
      { data: { choices: [{ delta: {}, finish_reason: 'tool_calls' }] } },
    ],
    expectedTools: {
      startCount: 1,
      startName: 'search',
      startToolCallId: 'call_1',
      deltaCount: 1,
      deltas: ['"test"}'],
    },
    reasoningEvents: [
      {
        data: {
          choices: [{
            delta: {
              content: [
                { type: 'thinking', thinking: [{ type: 'text', text: 'Let me think...' }] },
              ],
            },
          }],
        },
      },
      {
        data: {
          choices: [{
            delta: {
              content: [
                { type: 'text', text: 'The answer is 42' },
              ],
            },
          }],
        },
      },
      {
        data: {
          choices: [{ delta: {}, finish_reason: 'stop' }],
        },
      },
    ],
    expectedReasoning: {
      count: 1,
      deltas: ['Let me think...'],
      contentCount: 1,
      contentDeltas: ['The answer is 42'],
      hasDone: true,
    },
    statusEvents: [
      { data: { choices: [{ delta: {}, finish_reason: 'stop' }] } },
    ],
  },

  // -----------------------------------------------------------------------
  // Mistral — Mistral Small
  // -----------------------------------------------------------------------
  {
    providerId: 'mistral',
    model: 'mistral-small-2603',
    label: 'Mistral Small 4',
    chatEvents: [
      { data: { choices: [{ delta: { content: 'Hello' } }] } },
      { data: { choices: [{ delta: { content: ' from Devstral' } }] } },
      { data: { choices: [{ delta: {}, finish_reason: 'stop' }] } },
    ],
    expectedContentCount: 2,
    expectedContentDeltas: ['Hello', ' from Devstral'],
    toolEvents: [
      {
        data: {
          choices: [{
            delta: {
              tool_calls: [{
                id: 'call_dev_1',
                index: 0,
                function: { name: 'run_code', arguments: '{"lang":' },
              }],
            },
          }],
        },
      },
      {
        data: {
          choices: [{
            delta: {
              tool_calls: [{
                id: 'call_dev_1',
                index: 0,
                function: { arguments: '"python"}' },
              }],
            },
          }],
        },
      },
      { data: { choices: [{ delta: {}, finish_reason: 'tool_calls' }] } },
    ],
    expectedTools: {
      startCount: 1,
      startName: 'run_code',
      startToolCallId: 'call_dev_1',
      deltaCount: 1,
      deltas: ['"python"}'],
    },
    reasoningEvents: [
      {
        data: {
          choices: [{
            delta: {
              content: [
                { type: 'thinking', thinking: [{ type: 'text', text: 'Mistral small thought' }] },
              ],
            },
          }],
        },
      },
      {
        data: {
          choices: [{
            delta: {
              content: [
                { type: 'text', text: 'Small answer' },
              ],
            },
          }],
        },
      },
      {
        data: {
          choices: [{ delta: {}, finish_reason: 'stop' }],
        },
      },
    ],
    expectedReasoning: {
      count: 1,
      deltas: ['Mistral small thought'],
      contentCount: 1,
      contentDeltas: ['Small answer'],
      hasDone: true,
    },
    statusEvents: [
      { data: { choices: [{ delta: {}, finish_reason: 'stop' }] } },
    ],
  },

  // -----------------------------------------------------------------------
  // Cohere — Command A
  // -----------------------------------------------------------------------
  {
    providerId: 'cohere',
    model: 'command-a-03-2025',
    label: 'Command A',
    chatEvents: [
      { type: 'content-delta', delta: { message: { content: { text: 'Hello' } } } },
      { type: 'content-delta', delta: { message: { content: { text: ' world' } } } },
      { type: 'message-end' },
    ],
    expectedContentCount: 2,
    expectedContentDeltas: ['Hello', ' world'],
    toolEvents: [
      {
        type: 'tool-call-start',
        delta: {
          tool_call: {
            id: 'cohere_tc_1',
            function: { name: 'search' },
          },
        },
      },
      {
        type: 'tool-call-delta',
        delta: {
          tool_call: {
            id: 'cohere_tc_1',
            function: { arguments: '{"query":"test"}' },
          },
        },
      },
      { type: 'message-end' },
    ],
    expectedTools: {
      startCount: 1,
      startName: 'search',
      startToolCallId: 'cohere_tc_1',
      deltaCount: 1,
      deltas: ['{"query":"test"}'],
    },
    reasoningEvents: [
      { type: 'content-delta', delta: { message: { content: { thinking: 'Let me analyze...' } } } },
      { type: 'content-delta', delta: { message: { content: { thinking: ' the problem' } } } },
      { type: 'content-delta', delta: { message: { content: { text: 'The answer is 42' } } } },
      { type: 'message-end' },
    ],
    expectedReasoning: {
      count: 2,
      deltas: ['Let me analyze...', ' the problem'],
      contentCount: 1,
      contentDeltas: ['The answer is 42'],
      hasDone: true,
    },
    statusEvents: [{ type: 'message-end' }],
  },

  // -----------------------------------------------------------------------
  // Cohere — Command A Reasoning (reasoning model variant)
  // -----------------------------------------------------------------------
  {
    providerId: 'cohere',
    model: 'command-a-reasoning-08-2025',
    label: 'Command A Reasoning',
    chatEvents: [
      { type: 'content-delta', delta: { message: { content: { text: 'Reasoning hello' } } } },
      { type: 'message-end' },
    ],
    expectedContentCount: 1,
    expectedContentDeltas: ['Reasoning hello'],
    toolEvents: [
      {
        type: 'tool-plan-delta',
        delta: { message: { toolPlan: 'I should call a tool' } },
      },
      {
        type: 'tool-call-start',
        delta: {
          tool_call: {
            id: 'cohere_reasoning_tc_1',
            function: { name: 'search' },
          },
        },
      },
      {
        type: 'tool-call-delta',
        delta: {
          tool_call: {
            function: { arguments: '{"query":"reasoning"}' },
          },
        },
      },
      { type: 'message-end' },
    ],
    expectedTools: {
      startCount: 1,
      startName: 'search',
      startToolCallId: 'cohere_reasoning_tc_1',
      deltaCount: 1,
      deltas: ['{"query":"reasoning"}'],
    },
    reasoningEvents: [
      { type: 'tool-plan-delta', delta: { message: { toolPlan: 'Plan first' } } },
      { type: 'content-delta', delta: { message: { content: { thinking: 'Thinking block' } } } },
      { type: 'content-delta', delta: { message: { content: { text: 'Final answer' } } } },
      { type: 'message-end' },
    ],
    expectedReasoning: {
      count: 2,
      deltas: ['Plan first', 'Thinking block'],
      contentCount: 1,
      contentDeltas: ['Final answer'],
      hasDone: true,
    },
    statusEvents: [{ type: 'message-end' }],
  },

  // -----------------------------------------------------------------------
  // OpenAI — GPT-4.1-nano (standard)
  // -----------------------------------------------------------------------
  {
    providerId: 'openai',
    model: 'gpt-4.1-nano',
    label: 'GPT-4.1 Nano',
    chatEvents: [
      { type: 'response.created', response: { id: 'resp_test_123' } },
      { type: 'response.output_text.delta', delta: 'Hello' },
      { type: 'response.output_text.delta', delta: ' world' },
      { type: 'response.completed' },
    ],
    expectedContentCount: 2,
    expectedContentDeltas: ['Hello', ' world'],
    toolEvents: [
      { type: 'response.created', response: { id: 'resp_test_456' } },
      {
        type: 'response.output_item.added',
        item: {
          type: 'function_call',
          id: 'fc_item_1',
          call_id: 'call_1',
          name: 'search',
          arguments: '',
        },
      },
      {
        type: 'response.function_call_arguments.delta',
        item_id: 'fc_item_1',
        delta: '{"q":',
      },
      {
        type: 'response.function_call_arguments.delta',
        item_id: 'fc_item_1',
        delta: '"test"}',
      },
      { type: 'response.completed' },
    ],
    expectedTools: {
      startCount: 1,
      startName: 'search',
      startToolCallId: 'call_1',
      deltaCount: 2,
      deltas: ['{"q":', '"test"}'],
    },
    reasoningEvents: null,
    expectedReasoning: null,
    statusEvents: [
      { type: 'response.created', response: { id: 'resp_test_000' } },
      { type: 'response.completed' },
    ],
  },

  // -----------------------------------------------------------------------
  // OpenAI — GPT-5.5 (reasoning model)
  // -----------------------------------------------------------------------
  {
    providerId: 'openai',
    model: 'gpt-5.5',
    label: 'GPT-5.5',
    chatEvents: [
      { type: 'response.created', response: { id: 'resp_test_123' } },
      { type: 'response.output_text.delta', delta: 'Hello' },
      { type: 'response.output_text.delta', delta: ' world' },
      { type: 'response.completed' },
    ],
    expectedContentCount: 2,
    expectedContentDeltas: ['Hello', ' world'],
    toolEvents: [
      { type: 'response.created', response: { id: 'resp_test_556' } },
      {
        type: 'response.output_item.added',
        item: {
          type: 'function_call',
          id: 'fc_item_5',
          call_id: 'call_5',
          name: 'search',
          arguments: '',
        },
      },
      {
        type: 'response.function_call_arguments.delta',
        item_id: 'fc_item_5',
        delta: '{"q":',
      },
      {
        type: 'response.function_call_arguments.delta',
        item_id: 'fc_item_5',
        delta: '"reasoning"}',
      },
      { type: 'response.completed' },
    ],
    expectedTools: {
      startCount: 1,
      startName: 'search',
      startToolCallId: 'call_5',
      deltaCount: 2,
      deltas: ['{"q":', '"reasoning"}'],
    },
    reasoningEvents: [
      { type: 'response.created', response: { id: 'resp_test_789' } },
      { type: 'response.reasoning_text.delta', delta: 'Let me think...' },
      { type: 'response.reasoning_text.delta', delta: ' about this.' },
      { type: 'response.output_text.delta', delta: 'The answer is 42' },
      { type: 'response.completed' },
    ],
    expectedReasoning: {
      count: 2,
      deltas: ['Let me think...', ' about this.'],
      contentCount: 1,
      contentDeltas: ['The answer is 42'],
      hasDone: true,
    },
    statusEvents: [
      { type: 'response.created', response: { id: 'resp_test_000' } },
      { type: 'response.completed' },
    ],
  },

  // -----------------------------------------------------------------------
  // OpenAI — GPT-5.6 Sol (flagship reasoning model)
  // -----------------------------------------------------------------------
  {
    providerId: 'openai',
    model: 'gpt-5.6-sol',
    label: 'GPT-5.6 Sol',
    chatEvents: [
      { type: 'response.created', response: { id: 'resp_test_123' } },
      { type: 'response.output_text.delta', delta: 'Hello' },
      { type: 'response.output_text.delta', delta: ' world' },
      { type: 'response.completed' },
    ],
    expectedContentCount: 2,
    expectedContentDeltas: ['Hello', ' world'],
    toolEvents: [
      { type: 'response.created', response: { id: 'resp_test_556' } },
      {
        type: 'response.output_item.added',
        item: {
          type: 'function_call',
          id: 'fc_item_5',
          call_id: 'call_5',
          name: 'search',
          arguments: '',
        },
      },
      {
        type: 'response.function_call_arguments.delta',
        item_id: 'fc_item_5',
        delta: '{"q":',
      },
      {
        type: 'response.function_call_arguments.delta',
        item_id: 'fc_item_5',
        delta: '"reasoning"}',
      },
      { type: 'response.completed' },
    ],
    expectedTools: {
      startCount: 1,
      startName: 'search',
      startToolCallId: 'call_5',
      deltaCount: 2,
      deltas: ['{"q":', '"reasoning"}'],
    },
    reasoningEvents: [
      { type: 'response.created', response: { id: 'resp_test_789' } },
      { type: 'response.reasoning_text.delta', delta: 'Let me think...' },
      { type: 'response.reasoning_text.delta', delta: ' about this.' },
      { type: 'response.output_text.delta', delta: 'The answer is 42' },
      { type: 'response.completed' },
    ],
    expectedReasoning: {
      count: 2,
      deltas: ['Let me think...', ' about this.'],
      contentCount: 1,
      contentDeltas: ['The answer is 42'],
      hasDone: true,
    },
    statusEvents: [
      { type: 'response.created', response: { id: 'resp_test_000' } },
      { type: 'response.completed' },
    ],
  },

  // -----------------------------------------------------------------------
  // OpenAI — GPT-5.6 Terra (balanced reasoning model)
  // -----------------------------------------------------------------------
  {
    providerId: 'openai',
    model: 'gpt-5.6-terra',
    label: 'GPT-5.6 Terra',
    chatEvents: [
      { type: 'response.created', response: { id: 'resp_test_123' } },
      { type: 'response.output_text.delta', delta: 'Hello' },
      { type: 'response.output_text.delta', delta: ' world' },
      { type: 'response.completed' },
    ],
    expectedContentCount: 2,
    expectedContentDeltas: ['Hello', ' world'],
    toolEvents: [
      { type: 'response.created', response: { id: 'resp_test_556' } },
      {
        type: 'response.output_item.added',
        item: {
          type: 'function_call',
          id: 'fc_item_5',
          call_id: 'call_5',
          name: 'search',
          arguments: '',
        },
      },
      {
        type: 'response.function_call_arguments.delta',
        item_id: 'fc_item_5',
        delta: '{"q":',
      },
      {
        type: 'response.function_call_arguments.delta',
        item_id: 'fc_item_5',
        delta: '"reasoning"}',
      },
      { type: 'response.completed' },
    ],
    expectedTools: {
      startCount: 1,
      startName: 'search',
      startToolCallId: 'call_5',
      deltaCount: 2,
      deltas: ['{"q":', '"reasoning"}'],
    },
    reasoningEvents: [
      { type: 'response.created', response: { id: 'resp_test_789' } },
      { type: 'response.reasoning_text.delta', delta: 'Let me think...' },
      { type: 'response.reasoning_text.delta', delta: ' about this.' },
      { type: 'response.output_text.delta', delta: 'The answer is 42' },
      { type: 'response.completed' },
    ],
    expectedReasoning: {
      count: 2,
      deltas: ['Let me think...', ' about this.'],
      contentCount: 1,
      contentDeltas: ['The answer is 42'],
      hasDone: true,
    },
    statusEvents: [
      { type: 'response.created', response: { id: 'resp_test_000' } },
      { type: 'response.completed' },
    ],
  },

  // -----------------------------------------------------------------------
  // OpenAI — GPT-5.6 Luna (fast reasoning model)
  // -----------------------------------------------------------------------
  {
    providerId: 'openai',
    model: 'gpt-5.6-luna',
    label: 'GPT-5.6 Luna',
    chatEvents: [
      { type: 'response.created', response: { id: 'resp_test_123' } },
      { type: 'response.output_text.delta', delta: 'Hello' },
      { type: 'response.output_text.delta', delta: ' world' },
      { type: 'response.completed' },
    ],
    expectedContentCount: 2,
    expectedContentDeltas: ['Hello', ' world'],
    toolEvents: [
      { type: 'response.created', response: { id: 'resp_test_556' } },
      {
        type: 'response.output_item.added',
        item: {
          type: 'function_call',
          id: 'fc_item_5',
          call_id: 'call_5',
          name: 'search',
          arguments: '',
        },
      },
      {
        type: 'response.function_call_arguments.delta',
        item_id: 'fc_item_5',
        delta: '{"q":',
      },
      {
        type: 'response.function_call_arguments.delta',
        item_id: 'fc_item_5',
        delta: '"reasoning"}',
      },
      { type: 'response.completed' },
    ],
    expectedTools: {
      startCount: 1,
      startName: 'search',
      startToolCallId: 'call_5',
      deltaCount: 2,
      deltas: ['{"q":', '"reasoning"}'],
    },
    reasoningEvents: [
      { type: 'response.created', response: { id: 'resp_test_789' } },
      { type: 'response.reasoning_text.delta', delta: 'Let me think...' },
      { type: 'response.reasoning_text.delta', delta: ' about this.' },
      { type: 'response.output_text.delta', delta: 'The answer is 42' },
      { type: 'response.completed' },
    ],
    expectedReasoning: {
      count: 2,
      deltas: ['Let me think...', ' about this.'],
      contentCount: 1,
      contentDeltas: ['The answer is 42'],
      hasDone: true,
    },
    statusEvents: [
      { type: 'response.created', response: { id: 'resp_test_000' } },
      { type: 'response.completed' },
    ],
  },

  // -----------------------------------------------------------------------
  // OpenAI — GPT-5.4 Nano (standard reasoning model)
  // -----------------------------------------------------------------------
  {
    providerId: 'openai',
    model: 'gpt-5.4-nano',
    label: 'GPT-5.4 Nano',
    chatEvents: [
      { type: 'response.created', response: { id: 'resp_nano_123' } },
      { type: 'response.output_text.delta', delta: 'Nano' },
      { type: 'response.output_text.delta', delta: ' answer' },
      { type: 'response.completed' },
    ],
    expectedContentCount: 2,
    expectedContentDeltas: ['Nano', ' answer'],
    toolEvents: [
      { type: 'response.created', response: { id: 'resp_nano_tool' } },
      {
        type: 'response.output_item.added',
        item: {
          type: 'function_call',
          id: 'fc_item_nano',
          call_id: 'call_nano',
          name: 'search',
          arguments: '',
        },
      },
      {
        type: 'response.function_call_arguments.done',
        item_id: 'fc_item_nano',
        name: 'search',
        arguments: '{"q":"nano"}',
      },
      { type: 'response.completed' },
    ],
    expectedTools: {
      startCount: 1,
      startName: 'search',
      startToolCallId: 'call_nano',
      deltaCount: 1,
      deltas: ['{"q":"nano"}'],
    },
    reasoningEvents: [
      { type: 'response.created', response: { id: 'resp_nano_reasoning' } },
      { type: 'response.reasoning_summary_text.delta', delta: 'Nano summary' },
      { type: 'response.output_text.delta', delta: 'Nano final' },
      { type: 'response.completed' },
    ],
    expectedReasoning: {
      count: 1,
      deltas: ['Nano summary'],
      contentCount: 1,
      contentDeltas: ['Nano final'],
      hasDone: true,
    },
    statusEvents: [
      { type: 'response.created', response: { id: 'resp_nano_status' } },
      { type: 'response.completed' },
    ],
  },

  // -----------------------------------------------------------------------
  // Gemini — 3.5 Thinking
  // -----------------------------------------------------------------------
  {
    providerId: 'gemini',
    model: 'gemini-3.1-flash-lite',
    label: 'Gemini 3.1 Flash Lite',
    chatEvents: [
      { candidates: [{ content: { parts: [{ text: 'Hello' }] } }] },
      { candidates: [{ content: { parts: [{ text: ' world' }] } }] },
      { candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] },
    ],
    expectedContentCount: 2,
    expectedContentDeltas: ['Hello', ' world'],
    toolEvents: [
      {
        candidates: [{
          content: {
            parts: [{
              functionCall: { name: 'search', args: { query: 'test' } },
            }],
          },
        }],
      },
      { candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] },
    ],
    expectedTools: {
      startCount: 1,
      startName: 'search',
      startToolCallId: 'gemini_call_1',
      startArgs: '{"query":"test"}',
      deltaCount: 0,
    },
    reasoningEvents: [
      {
        candidates: [{
          content: {
            parts: [
              { text: 'Flash thought', thought: true },
              { text: 'Flash answer' },
            ],
          },
          finishReason: 'STOP',
        }],
      },
    ],
    expectedReasoning: {
      count: 1,
      deltas: ['Flash thought'],
      contentCount: 1,
      contentDeltas: ['Flash answer'],
      hasDone: true,
    },
    statusEvents: [
      { candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] },
    ],
  },

  // -----------------------------------------------------------------------
  // Gemini — 3.5 Flash (reasoning model)
  // -----------------------------------------------------------------------
  {
    providerId: 'gemini',
    model: 'gemini-3.5-flash',
    label: 'Gemini 3.5 Flash',
    chatEvents: [
      { candidates: [{ content: { parts: [{ text: 'Hello' }] } }] },
      { candidates: [{ content: { parts: [{ text: ' world' }] } }] },
      { candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] },
    ],
    expectedContentCount: 2,
    expectedContentDeltas: ['Hello', ' world'],
    toolEvents: [
      {
        candidates: [{
          content: {
            parts: [{
              functionCall: { name: 'search', args: { query: 'pro' } },
            }],
          },
        }],
      },
      { candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] },
    ],
    expectedTools: {
      startCount: 1,
      startName: 'search',
      startToolCallId: 'gemini_call_1',
      startArgs: '{"query":"pro"}',
      deltaCount: 0,
    },
    reasoningEvents: [
      {
        candidates: [{
          content: {
            parts: [
              { text: 'Pro thought', thought: true },
              { text: 'Pro answer' },
            ],
          },
          finishReason: 'STOP',
        }],
      },
    ],
    expectedReasoning: {
      count: 1,
      deltas: ['Pro thought'],
      contentCount: 1,
      contentDeltas: ['Pro answer'],
      hasDone: true,
    },
    statusEvents: [
      {
        candidates: [{
          content: { parts: [{ text: 'Answer' }] },
          finishReason: 'STOP',
        }],
      },
    ],
  },

  // -----------------------------------------------------------------------
  // Gemini — 3.7 Flash (reasoning model)
  // -----------------------------------------------------------------------
  {
    providerId: 'gemini',
    model: 'gemini-3.7-flash',
    label: 'Gemini 3.7 Flash',
    chatEvents: [
      { candidates: [{ content: { parts: [{ text: 'Hello' }] } }] },
      { candidates: [{ content: { parts: [{ text: ' world' }] } }] },
      { candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] },
    ],
    expectedContentCount: 2,
    expectedContentDeltas: ['Hello', ' world'],
    toolEvents: [
      {
        candidates: [{
          content: {
            parts: [{
              functionCall: { name: 'search', args: { query: 'flash' } },
            }],
          },
        }],
      },
      { candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] },
    ],
    expectedTools: {
      startCount: 1,
      startName: 'search',
      startToolCallId: 'gemini_call_1',
      startArgs: '{"query":"flash"}',
      deltaCount: 0,
    },
    reasoningEvents: [
      {
        candidates: [{
          content: {
            parts: [
              { text: 'Flash thought', thought: true },
              { text: 'Flash answer' },
            ],
          },
          finishReason: 'STOP',
        }],
      },
    ],
    expectedReasoning: {
      count: 1,
      deltas: ['Flash thought'],
      contentCount: 1,
      contentDeltas: ['Flash answer'],
      hasDone: true,
    },
    statusEvents: [
      {
        candidates: [{
          content: { parts: [{ text: 'Answer' }] },
          finishReason: 'STOP',
        }],
      },
    ],
  },

  // -----------------------------------------------------------------------
  // GCP — Gemini 3.1 Flash Lite on GCP (BR-43)
  // Identical Gemini SSE wire shape (candidates/parts/functionCall/thought) —
  // the runtime reuses the Gemini SSE→event mapper (BR43-D4 REUSE). Only the
  // attribution prefix differs: tool-call ids are `gcp_call_…` (M4).
  // -----------------------------------------------------------------------
  {
    providerId: 'gcp',
    model: 'google/gemini-3.1-flash-lite@gcp',
    label: 'Gemini 3.1 Flash Lite on GCP',
    chatEvents: [
      { candidates: [{ content: { parts: [{ text: 'Hello' }] } }] },
      { candidates: [{ content: { parts: [{ text: ' world' }] } }] },
      { candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] },
    ],
    expectedContentCount: 2,
    expectedContentDeltas: ['Hello', ' world'],
    toolEvents: [
      {
        candidates: [{
          content: {
            parts: [{
              functionCall: { name: 'search', args: { query: 'test' } },
            }],
          },
        }],
      },
      { candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] },
    ],
    expectedTools: {
      startCount: 1,
      startName: 'search',
      startToolCallId: 'gcp_call_1',
      startArgs: '{"query":"test"}',
      deltaCount: 0,
    },
    reasoningEvents: [
      {
        candidates: [{
          content: {
            parts: [
              { text: 'GCP lite thought', thought: true },
              { text: 'GCP lite answer' },
            ],
          },
          finishReason: 'STOP',
        }],
      },
    ],
    expectedReasoning: {
      count: 1,
      deltas: ['GCP lite thought'],
      contentCount: 1,
      contentDeltas: ['GCP lite answer'],
      hasDone: true,
    },
    statusEvents: [
      { candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] },
    ],
  },

  // -----------------------------------------------------------------------
  // GCP — Gemini 3.5 Flash on GCP (reasoning model) (BR-43)
  // -----------------------------------------------------------------------
  {
    providerId: 'gcp',
    model: 'google/gemini-3.5-flash@gcp',
    label: 'Gemini 3.5 Flash on GCP',
    chatEvents: [
      { candidates: [{ content: { parts: [{ text: 'Hello' }] } }] },
      { candidates: [{ content: { parts: [{ text: ' world' }] } }] },
      { candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] },
    ],
    expectedContentCount: 2,
    expectedContentDeltas: ['Hello', ' world'],
    toolEvents: [
      {
        candidates: [{
          content: {
            parts: [{
              functionCall: { name: 'search', args: { query: 'pro' } },
            }],
          },
        }],
      },
      { candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] },
    ],
    expectedTools: {
      startCount: 1,
      startName: 'search',
      startToolCallId: 'gcp_call_1',
      startArgs: '{"query":"pro"}',
      deltaCount: 0,
    },
    reasoningEvents: [
      {
        candidates: [{
          content: {
            parts: [
              { text: 'GCP thought', thought: true },
              { text: 'GCP answer' },
            ],
          },
          finishReason: 'STOP',
        }],
      },
    ],
    expectedReasoning: {
      count: 1,
      deltas: ['GCP thought'],
      contentCount: 1,
      contentDeltas: ['GCP answer'],
      hasDone: true,
    },
    statusEvents: [
      {
        candidates: [{
          content: { parts: [{ text: 'Answer' }] },
          finishReason: 'STOP',
        }],
      },
    ],
  },

  // -----------------------------------------------------------------------
  // GCP — Claude Sonnet 4.6 on GCP (Gemini SSE wire format via Vertex AI)
  // Same candidates/parts shape as other GCP models — the runtime reuses
  // the Gemini SSE→event mapper. Attribution prefix: `gcp_call_…` (M4).
  // -----------------------------------------------------------------------
  {
    providerId: 'gcp',
    model: 'anthropic/claude-sonnet-4-6@gcp',
    label: 'Claude Sonnet 4.6 on GCP',
    chatEvents: [
      { candidates: [{ content: { parts: [{ text: 'Hello' }] } }] },
      { candidates: [{ content: { parts: [{ text: ' GCP' }] } }] },
      { candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] },
    ],
    expectedContentCount: 2,
    expectedContentDeltas: ['Hello', ' GCP'],
    toolEvents: [
      {
        candidates: [{
          content: {
            parts: [{
              functionCall: { name: 'search', args: { query: 'test' } },
            }],
          },
        }],
      },
      { candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] },
    ],
    expectedTools: {
      startCount: 1,
      startName: 'search',
      startToolCallId: 'gcp_call_1',
      startArgs: '{"query":"test"}',
      deltaCount: 0,
    },
    reasoningEvents: [
      {
        candidates: [{
          content: {
            parts: [
              { text: 'GCP sonnet thought', thought: true },
              { text: 'GCP sonnet answer' },
            ],
          },
          finishReason: 'STOP',
        }],
      },
    ],
    expectedReasoning: {
      count: 1,
      deltas: ['GCP sonnet thought'],
      contentCount: 1,
      contentDeltas: ['GCP sonnet answer'],
      hasDone: true,
    },
    statusEvents: [
      { candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] },
    ],
  },

  // -----------------------------------------------------------------------
  // GCP — Claude Opus 4.6 on GCP (Gemini SSE wire format via Vertex AI)
  // -----------------------------------------------------------------------
  {
    providerId: 'gcp',
    model: 'anthropic/claude-opus-4-6@gcp',
    label: 'Claude Opus 4.6 on GCP',
    chatEvents: [
      { candidates: [{ content: { parts: [{ text: 'Hello' }] } }] },
      { candidates: [{ content: { parts: [{ text: ' Opus' }] } }] },
      { candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] },
    ],
    expectedContentCount: 2,
    expectedContentDeltas: ['Hello', ' Opus'],
    toolEvents: [
      {
        candidates: [{
          content: {
            parts: [{
              functionCall: { name: 'search', args: { query: 'opus' } },
            }],
          },
        }],
      },
      { candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] },
    ],
    expectedTools: {
      startCount: 1,
      startName: 'search',
      startToolCallId: 'gcp_call_1',
      startArgs: '{"query":"opus"}',
      deltaCount: 0,
    },
    reasoningEvents: [
      {
        candidates: [{
          content: {
            parts: [
              { text: 'GCP opus thought', thought: true },
              { text: 'GCP opus answer' },
            ],
          },
          finishReason: 'STOP',
        }],
      },
    ],
    expectedReasoning: {
      count: 1,
      deltas: ['GCP opus thought'],
      contentCount: 1,
      contentDeltas: ['GCP opus answer'],
      hasDone: true,
    },
    statusEvents: [
      { candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] },
    ],
  },
];

function addTransportEquivalentFixture(
  providerId: string,
  sourceModel: string,
  model: string,
  label: string,
): void {
  const source = STREAM_TEST_MATRIX.find(
    (fixture) => fixture.providerId === providerId && fixture.model === sourceModel,
  );
  if (!source) throw new Error(`Missing stream fixture for ${providerId}:${sourceModel}`);
  STREAM_TEST_MATRIX.push({ ...source, model, label });
}

// A provider whose runtime normalization reuses another provider's path
// clones that provider's fixture and only overrides the identity. The rows
// pin the normalizer (mocked provider chunks), not the live wire shape.
function addSharedNormalizerFixture(
  sourceProviderId: string,
  sourceModel: string,
  providerId: string,
  model: string,
  label: string,
): void {
  const source = STREAM_TEST_MATRIX.find(
    (fixture) => fixture.providerId === sourceProviderId && fixture.model === sourceModel,
  );
  if (!source) throw new Error(`Missing stream fixture for ${sourceProviderId}:${sourceModel}`);
  STREAM_TEST_MATRIX.push({ ...source, providerId, model, label });
}

addTransportEquivalentFixture('anthropic', 'claude-fable-5', 'claude-fable-5-1', 'Claude Fable 5.1');
addTransportEquivalentFixture('anthropic', 'claude-fable-5-1', 'claude-fable-5-2', 'Claude Fable 5.2');
// Owner rule: bare `claude-*-5-5` ids are gateway aliases, never advertised
// Anthropic catalog models, so they carry no product stream fixture.
addTransportEquivalentFixture('mistral', 'magistral-medium-2509', 'mistral-large-4', 'Mistral Large 4');
addTransportEquivalentFixture('mistral', 'magistral-medium-2509', 'mistral-medium-3.5', 'Mistral Medium 3.5');
addTransportEquivalentFixture('mistral', 'magistral-medium-2509', 'zai-glm-5-3', 'GLM 5.3 (Mistral)');
addTransportEquivalentFixture('mistral', 'magistral-medium-2509', 'zai-glm-5-3-flash', 'GLM 5.3 Flash (Mistral)');
addTransportEquivalentFixture('mistral', 'magistral-medium-2509', 'deepseek-v4-1-flash-1017', 'DeepSeek 4.1 Flash (Mistral)');
addTransportEquivalentFixture('mistral', 'magistral-medium-2509', 'mistral-5-flash', 'Mistral 5 Flash');
addTransportEquivalentFixture('mistral', 'magistral-medium-2509', 'mistral-5-nano', 'Mistral 5 Nano');
addTransportEquivalentFixture('openai', 'gpt-5.6-sol', 'gpt-6-astra', 'GPT-6 Astra');
addTransportEquivalentFixture('openai', 'gpt-6-astra', 'gpt-6.2-astra', 'GPT-6.2-Astra');
addTransportEquivalentFixture('openai', 'gpt-6.2-astra', 'gpt-6.3-astra', 'GPT-6.3-Astra');
addTransportEquivalentFixture('openai', 'gpt-5.6-sol', 'gpt-6-sol', 'GPT-6 Sol');
addTransportEquivalentFixture('openai', 'gpt-6-sol', 'gpt-6.1-sol', 'GPT-6.1 Sol');
addTransportEquivalentFixture('openai', 'gpt-6.1-sol', 'gpt-6.2-sol', 'GPT-6.2 Sol');
addTransportEquivalentFixture('openai', 'gpt-5.6-terra', 'gpt-6.1-terra', 'GPT-6.1 Terra');
addTransportEquivalentFixture('openai', 'gpt-5.6-luna', 'gpt-6-luna', 'GPT-6 Luna');
addTransportEquivalentFixture('gemini', 'gemini-3.7-flash', 'gemini-3.8-flash', 'Gemini 3.8 Flash');
addTransportEquivalentFixture('gemini', 'gemini-3.8-flash', 'gemini-4-argon', 'Gemini 4 Argon');
addTransportEquivalentFixture('gemini', 'gemini-4-argon', 'gemini-4-carbon', 'Gemini 4 Carbon');
addTransportEquivalentFixture('gemini', 'gemini-4-argon', 'gemini-4-neon', 'Gemini 4 Neon');
addTransportEquivalentFixture('gemini', 'gemini-4-argon', 'gemini-4-hydrogen', 'Gemini 4 Hydrogen');
addTransportEquivalentFixture('gemini', 'gemini-4-argon', 'gemini-4-helium', 'Gemini 4 Helium');
// Meta Muse (S4): callLLMStream falls through to the OpenAI Responses
// normalization path for `muse`, and mesh-dispatch delegates to the registry
// provider (spy-interposable like every other row). Clone the reasoning-model
// fixture (muse tier is `advanced`, tools supported) for both catalog models.
// [GAP] live Muse SSE chunk shape unverified — these rows pin the normalizer.
addSharedNormalizerFixture('openai', 'gpt-5.5', 'muse', 'muse-spark-1.3', 'Muse Spark 1.3');
addSharedNormalizerFixture('openai', 'gpt-5.5', 'muse', 'muse-spark-1.3-contributor', 'Muse Spark 1.3 Contributor');
addSharedNormalizerFixture('openai', 'gpt-5.5', 'muse', 'muse-wonder-1.0', 'Muse Wonder');
addSharedNormalizerFixture('openai', 'gpt-5.5', 'muse', 'muse-ember-1.0', 'Muse Ember');
addSharedNormalizerFixture('openai', 'gpt-5.5', 'muse', 'muse-ember-1.1', 'Muse Ember 1.1');
addSharedNormalizerFixture('openai', 'gpt-5.5', 'muse', 'muse-wonder-full-1.0', 'Muse Wonder Full');

// ---------------------------------------------------------------------------
// Additional Cohere-specific tests that don't fit the matrix pattern
// ---------------------------------------------------------------------------

const COHERE_TOOL_START_NAME_VARIANT = {
  providerId: 'cohere',
  model: 'command-a-03-2025',
  label: 'Command A (toolCalls name variant)',
  events: [
    {
      type: 'tool-call-start',
      delta: {
        message: {
          toolCalls: {
            id: 'cohere_tc_2',
            type: 'function',
            function: { name: 'calculator', arguments: '' },
          },
        },
      },
    },
    { type: 'message-end' },
  ],
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('LLM stream event normalization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // BR-43 — stub the GCP ADC mint so the pre-dispatch bearer mint in
    // toMeshAuthInput resolves deterministically (no live ADC call). The GCP
    // matrix rows then reach the spied provider.streamGenerate like every other
    // provider, exercising the shared Gemini SSE→event mapper.
    __resetGcpTokenCache();
    __setGcpAdcMinter(async () => ({
      token: 'stub-gcp-bearer',
      expiresAtMs: Number.MAX_SAFE_INTEGER,
    }));
  });

  it('has a stream fixture for every advertised model capability', async () => {
    const { providerRegistry } = await import('../../src/services/provider-registry');
    const matrixByKey = new Map(
      STREAM_TEST_MATRIX.map((config) => [`${config.providerId}:${config.model}`, config]),
    );
    const catalogModels = providerRegistry.listModels();

    expect([...matrixByKey.keys()].sort()).toEqual(
      catalogModels.map((model) => `${model.providerId}:${model.modelId}`).sort(),
    );

    for (const model of catalogModels) {
      const key = `${model.providerId}:${model.modelId}`;
      const config = matrixByKey.get(key);
      expect(config, key).toBeDefined();
      if (model.supportsTools) {
        expect(config?.toolEvents, `${key} tool fixture`).not.toBeNull();
      }
      if (model.reasoningTier !== 'none') {
        expect(config?.reasoningEvents, `${key} reasoning fixture`).not.toBeNull();
      }
    }
  });

  describe.each(STREAM_TEST_MATRIX)(
    '$label ($providerId / $model)',
    (config) => {
      it('should normalize content deltas', async () => {
        const { providerRegistry } = await import('../../src/services/provider-registry');
        const provider = providerRegistry.requireProvider(config.providerId);
        vi.spyOn(provider, 'streamGenerate').mockResolvedValue(
          (async function* () {
            for (const evt of config.chatEvents) yield evt;
          })(),
        );

        const { callLLMStream } = await import('../../src/services/llm-runtime');

        const events = await collectStreamEvents(
          callLLMStream({
            messages: [{ role: 'user', content: 'Hi' }],
            providerId: config.providerId,
            model: config.model,
          }),
        );

        const contentDeltas = events.filter((e) => e.type === 'content_delta');
        expect(contentDeltas).toHaveLength(config.expectedContentCount);
        config.expectedContentDeltas.forEach((expected, i) => {
          expect((contentDeltas[i].data as { delta: string }).delta).toBe(expected);
        });

        const doneEvents = events.filter((e) => e.type === 'done');
        expect(doneEvents).toHaveLength(1);
      });

      it.skipIf(!config.toolEvents)('should normalize tool calls', async () => {
        const { providerRegistry } = await import('../../src/services/provider-registry');
        const provider = providerRegistry.requireProvider(config.providerId);
        vi.spyOn(provider, 'streamGenerate').mockResolvedValue(
          (async function* () {
            for (const evt of config.toolEvents!) yield evt;
          })(),
        );

        const { callLLMStream } = await import('../../src/services/llm-runtime');

        const events = await collectStreamEvents(
          callLLMStream({
            messages: [{ role: 'user', content: 'Search something' }],
            providerId: config.providerId,
            model: config.model,
          }),
        );

        const toolStarts = events.filter((e) => e.type === 'tool_call_start');
        expect(toolStarts).toHaveLength(config.expectedTools!.startCount);
        expect((toolStarts[0].data as { name: string }).name).toBe(config.expectedTools!.startName);

        if (config.expectedTools!.startToolCallId) {
          expect((toolStarts[0].data as { tool_call_id: string }).tool_call_id).toBe(
            config.expectedTools!.startToolCallId,
          );
        }

        if (config.expectedTools!.startArgs) {
          expect((toolStarts[0].data as { args: string }).args).toBe(config.expectedTools!.startArgs);
        }

        const toolDeltas = events.filter((e) => e.type === 'tool_call_delta');
        expect(toolDeltas).toHaveLength(config.expectedTools!.deltaCount);
        if (config.expectedTools!.deltas) {
          config.expectedTools!.deltas.forEach((expected, i) => {
            expect((toolDeltas[i].data as { delta: string }).delta).toBe(expected);
          });
        }
      });

      it.skipIf(!config.reasoningEvents)('should normalize reasoning deltas', async () => {
        const { providerRegistry } = await import('../../src/services/provider-registry');
        const provider = providerRegistry.requireProvider(config.providerId);

        vi.spyOn(provider, 'streamGenerate').mockResolvedValue(
          (async function* () {
            for (const evt of config.reasoningEvents!) yield evt;
          })(),
        );

        const { callLLMStream } = await import('../../src/services/llm-runtime');

        const events = await collectStreamEvents(
          callLLMStream({
            messages: [{ role: 'user', content: 'Think about this' }],
            providerId: config.providerId,
            model: config.model,
          }),
        );

        const reasoningDeltas = events.filter((e) => e.type === 'reasoning_delta');
        expect(reasoningDeltas).toHaveLength(config.expectedReasoning!.count);
        config.expectedReasoning!.deltas.forEach((expected, i) => {
          expect((reasoningDeltas[i].data as { delta: string }).delta).toBe(expected);
        });

        if (config.expectedReasoning!.contentCount != null) {
          const contentDeltas = events.filter((e) => e.type === 'content_delta');
          expect(contentDeltas).toHaveLength(config.expectedReasoning!.contentCount);
          if (config.expectedReasoning!.contentDeltas) {
            config.expectedReasoning!.contentDeltas.forEach((expected, i) => {
              expect((contentDeltas[i].data as { delta: string }).delta).toBe(expected);
            });
          }
        }

        if (config.expectedReasoning!.hasDone) {
          const doneEvents = events.filter((e) => e.type === 'done');
          expect(doneEvents).toHaveLength(1);
        }
      });

      it('should emit status started event at the beginning', async () => {
        const { providerRegistry } = await import('../../src/services/provider-registry');
        const provider = providerRegistry.requireProvider(config.providerId);
        vi.spyOn(provider, 'streamGenerate').mockResolvedValue(
          (async function* () {
            for (const evt of config.statusEvents) yield evt;
          })(),
        );

        const { callLLMStream } = await import('../../src/services/llm-runtime');

        const events = await collectStreamEvents(
          callLLMStream({
            messages: [{ role: 'user', content: 'Hi' }],
            providerId: config.providerId,
            model: config.model,
          }),
        );

        expect(events[0].type).toBe('status');
        expect((events[0].data as { state: string }).state).toBe('started');
      });
    },
  );

  // -------------------------------------------------------------------------
  // Cohere-specific: tool-call-start with toolCalls name variant
  // -------------------------------------------------------------------------
  it('should normalize Cohere tool-call-start with name field directly', async () => {
    const { providerRegistry } = await import('../../src/services/provider-registry');
    const provider = providerRegistry.requireProvider(COHERE_TOOL_START_NAME_VARIANT.providerId);
    vi.spyOn(provider, 'streamGenerate').mockResolvedValue(
      (async function* () {
        for (const evt of COHERE_TOOL_START_NAME_VARIANT.events) yield evt;
      })(),
    );

    const { callLLMStream } = await import('../../src/services/llm-runtime');

    const events = await collectStreamEvents(
      callLLMStream({
        messages: [{ role: 'user', content: 'Calculate' }],
        providerId: COHERE_TOOL_START_NAME_VARIANT.providerId,
        model: COHERE_TOOL_START_NAME_VARIANT.model,
      }),
    );

    const toolStarts = events.filter((e) => e.type === 'tool_call_start');
    expect(toolStarts).toHaveLength(1);
    expect((toolStarts[0].data as { name: string }).name).toBe('calculator');
  });

  // -------------------------------------------------------------------------
  // Gemini 3.5 Flash: status + content (original test combined both)
  // -------------------------------------------------------------------------
  it('should emit status and content for Gemini 3.5 Flash', async () => {
    const { providerRegistry } = await import('../../src/services/provider-registry');
    const provider = providerRegistry.requireProvider('gemini');
    vi.spyOn(provider, 'streamGenerate').mockResolvedValue(
      (async function* () {
        yield {
          candidates: [{
            content: { parts: [{ text: 'Answer' }] },
            finishReason: 'STOP',
          }],
        };
      })(),
    );

    const { callLLMStream } = await import('../../src/services/llm-runtime');

    const events = await collectStreamEvents(
      callLLMStream({
        messages: [{ role: 'user', content: 'Think about this' }],
        providerId: 'gemini',
        model: 'gemini-3.5-flash',
      }),
    );

    expect(events[0].type).toBe('status');
    expect((events[0].data as { state: string }).state).toBe('started');

    const contentDeltas = events.filter((e) => e.type === 'content_delta');
    expect(contentDeltas).toHaveLength(1);
    expect((contentDeltas[0].data as { delta: string }).delta).toBe('Answer');

    const doneEvents = events.filter((e) => e.type === 'done');
    expect(doneEvents).toHaveLength(1);
  });

  it('should keep Gemini thought parts out of assistant content', async () => {
    const { providerRegistry } = await import('../../src/services/provider-registry');
    const provider = providerRegistry.requireProvider('gemini');
    vi.spyOn(provider, 'streamGenerate').mockResolvedValue(
      (async function* () {
        yield {
          candidates: [{
            content: {
              parts: [
                { text: 'hidden planning', thought: true },
                { text: 'Visible answer' },
              ],
            },
            finishReason: 'STOP',
          }],
        };
      })(),
    );

    const { callLLMStream } = await import('../../src/services/llm-runtime');

    const events = await collectStreamEvents(
      callLLMStream({
        messages: [{ role: 'user', content: 'Answer' }],
        providerId: 'gemini',
        model: 'gemini-3.5-flash',
      }),
    );

    const contentDeltas = events.filter((e) => e.type === 'content_delta');
    expect(contentDeltas).toHaveLength(1);
    expect((contentDeltas[0].data as { delta: string }).delta).toBe('Visible answer');

    const reasoningDeltas = events.filter((e) => e.type === 'reasoning_delta');
    expect(reasoningDeltas).toHaveLength(1);
    expect((reasoningDeltas[0].data as { delta: string }).delta).toBe('hidden planning');
  });

  it('should preserve mesh reasoning for retired GPT-4.1 Nano after cutover to its reasoning-capable successor', async () => {
    const { providerRegistry } = await import('../../src/services/provider-registry');
    const provider = providerRegistry.requireProvider('openai');
    let capturedRequest: unknown;
    vi.spyOn(provider, 'streamGenerate').mockImplementation(async (request) => {
      capturedRequest = request;
      return (async function* () {
        yield { type: 'response.created', response: { id: 'resp_no_reasoning' } };
        yield { type: 'response.output_text.delta', delta: 'No reasoning params' };
        yield { type: 'response.completed' };
      })();
    });

    const { callLLMStream } = await import('../../src/services/llm-runtime');

    const events = await collectStreamEvents(
      callLLMStream({
        messages: [{ role: 'user', content: 'Hi' }],
        providerId: 'openai',
        model: 'gpt-4.1-nano',
        reasoningEffort: 'medium',
        reasoningSummary: 'auto',
      }),
    );

    const requestOptions = (capturedRequest as { requestOptions?: { reasoning?: unknown } }).requestOptions;
    expect(requestOptions?.reasoning).toEqual({ effort: 'medium', summary: 'auto' });
    expect(events.some((event) => event.type === 'content_delta')).toBe(true);
    expect(events.some((event) => event.type === 'done')).toBe(true);
  });

  it('should record failed Codex outcome when a Responses stream emits an error and ends', async () => {
    const providerConnections = await import('../../src/services/provider-connections');
    const recordOutcome = vi.fn().mockResolvedValue(undefined);
    vi.mocked(providerConnections.getOpenAITransportMode).mockResolvedValue('codex');
    vi.mocked(providerConnections.resolveConnectedCodexTransport).mockResolvedValue({
      accessToken: 'codex-access-token',
      accountId: 'chatgpt-account-1',
      stableSessionId: 'codex-stable-session',
      recordOutcome,
    });

    const { providerRegistry } = await import('../../src/services/provider-registry');
    const provider = providerRegistry.requireProvider('openai');
    vi.spyOn(provider, 'streamGenerate').mockImplementation(async () => {
      return (async function* () {
        yield {
          type: 'response.error',
          error: { message: 'Codex stream failed', request_id: 'req_codex_failed' },
        };
      })();
    });

    const { callLLMStream } = await import('../../src/services/llm-runtime');

    const events = await collectStreamEvents(
      callLLMStream({
        messages: [{ role: 'user', content: 'Hi' }],
        providerId: 'openai',
        model: 'gpt-5.5',
        userId: 'user-1',
        workspaceId: 'workspace-1',
      }),
    );

    expect(events.filter((event) => event.type === 'done')).toHaveLength(0);
    expect(events).toContainEqual({
      type: 'error',
      data: { message: 'Codex stream failed', request_id: 'req_codex_failed' },
    });
    expect(recordOutcome).toHaveBeenCalledWith({
      status: 'failed',
      errorMessage: 'Codex stream failed',
    });
  });

  it('should route Codex OAuth streams through Responses semantics and preserve completed usage', async () => {
    const providerConnections = await import('../../src/services/provider-connections');
    vi.mocked(providerConnections.getOpenAITransportMode).mockResolvedValue('codex');
    vi.mocked(providerConnections.resolveConnectedCodexTransport).mockResolvedValue({
      accessToken: 'codex-access-token',
      accountId: 'chatgpt-account-1',
      stableSessionId: 'codex-stable-session',
      recordOutcome: vi.fn().mockResolvedValue(undefined),
    });

    const { providerRegistry } = await import('../../src/services/provider-registry');
    const provider = providerRegistry.requireProvider('openai');
    let capturedRequest: unknown;
    vi.spyOn(provider, 'streamGenerate').mockImplementation(async (request) => {
      capturedRequest = request;
      return (async function* () {
        yield { type: 'response.created', response: { id: 'resp_codex' } };
        yield { type: 'response.output_text.delta', delta: 'Codex answer' };
        yield {
          type: 'response.completed',
          response: { usage: { input_tokens: 11, output_tokens: 7, total_tokens: 18 } },
        };
      })();
    });

    const { callLLMStream } = await import('../../src/services/llm-runtime');

    const events = await collectStreamEvents(
      callLLMStream({
        messages: [
          { role: 'system', content: [{ type: 'text', text: 'System block' }] },
          { role: 'developer', content: 'Developer instruction' },
          { role: 'user', content: 'Hi' },
        ] as never,
        providerId: 'openai',
        model: 'gpt-5.5',
        userId: 'user-1',
        workspaceId: 'workspace-1',
        reasoningEffort: 'xhigh',
        maxOutputTokens: 123,
      }),
    );

    const requestOptions = (capturedRequest as {
      mode?: string;
      requestOptions?: {
        instructions?: string;
        reasoning?: { effort?: string };
        max_output_tokens?: number;
        store?: boolean;
      };
      codexTransport?: unknown;
    }).requestOptions;

    expect((capturedRequest as { mode?: string }).mode).toBe('responses');
    expect((capturedRequest as { codexTransport?: unknown }).codexTransport).toBeTruthy();
    expect(requestOptions?.store).toBe(false);
    expect(requestOptions?.instructions).toBe('System block\n\nDeveloper instruction');
    expect(requestOptions?.reasoning?.effort).toBe('high');
    expect(requestOptions?.max_output_tokens).toBeUndefined();

    const doneEvents = events.filter((event) => event.type === 'done');
    expect(doneEvents).toHaveLength(1);
    expect(doneEvents[0].data).toEqual({
      usage: { input_tokens: 11, output_tokens: 7, total_tokens: 18 },
    });
  });

  it('should convert image content parts for OpenAI Responses input without stringifying them', async () => {
    const { providerRegistry } = await import('../../src/services/provider-registry');
    const provider = providerRegistry.requireProvider('openai');
    let capturedRequest: unknown;
    vi.spyOn(provider, 'streamGenerate').mockImplementation(async (request) => {
      capturedRequest = request;
      return (async function* () {
        yield { type: 'response.created', response: { id: 'resp_image' } };
        yield { type: 'response.output_text.delta', delta: 'Image received' };
        yield { type: 'response.completed' };
      })();
    });

    const { callLLMStream } = await import('../../src/services/llm-runtime');

    await collectStreamEvents(
      callLLMStream({
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'Describe this' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
          ],
        }] as never,
        providerId: 'openai',
        model: 'gpt-5.5',
      }),
    );

    const requestOptions = (capturedRequest as { requestOptions?: { input?: Array<{ content?: unknown }> } }).requestOptions;
    expect(requestOptions?.input?.[0]?.content).toEqual([
      { type: 'input_text', text: 'Describe this' },
      { type: 'input_image', image_url: 'data:image/png;base64,iVBORw0KGgo=', detail: 'auto' },
    ]);
  });

  it('should preserve image content parts for Mistral chat input', async () => {
    const { providerRegistry } = await import('../../src/services/provider-registry');
    const provider = providerRegistry.requireProvider('mistral');
    const dispatch = vi.spyOn(provider, 'streamGenerate').mockResolvedValue(
      (async function* () {
        yield { choices: [{ delta: { content: 'Red image' } }] };
        yield { choices: [{ delta: {}, finish_reason: 'stop' }] };
      })(),
    );
    const { callLLMStream } = await import('../../src/services/llm-runtime');
    const content = [
      { type: 'text', text: 'Describe this image' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
    ];
    const events = await collectStreamEvents(callLLMStream({
      messages: [{ role: 'user', content }] as never,
      providerId: 'mistral', model: 'mistral-small-2603',
    }));
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      requestOptions: expect.objectContaining({ messages: [{ role: 'user', content }] }),
    }));
    expect(events.filter((event) => event.type === 'content_delta')).toHaveLength(1);
  });

  it('should stream Mistral images with instructions and tools without a separate analysis call', async () => {
    const { providerRegistry } = await import('../../src/services/provider-registry');
    const provider = providerRegistry.requireProvider('mistral');
    const analyze = vi.spyOn(provider, 'generate').mockResolvedValue({
      choices: [{ message: { content: '' } }],
    });
    const dispatch = vi.spyOn(provider, 'streamGenerate').mockResolvedValue(
      (async function* () { yield { choices: [{ delta: { content: 'Blue' } }] }; })(),
    );
    const { callLLMStream } = await import('../../src/services/llm-runtime');
    const system = { role: 'system', content: 'Application instructions' };
    const content = [
      { type: 'text', text: 'Describe this image' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
    ];
    const tools = [{ type: 'function', function: { name: 'lookup', description: 'Look up data', parameters: { type: 'object', properties: {} } } }];
    const events = await collectStreamEvents(callLLMStream({
      messages: [system, { role: 'user', content }] as never,
      tools: tools as never, providerId: 'mistral', model: 'mistral-small-2603',
    }));
    expect(analyze).not.toHaveBeenCalled();
    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      requestOptions: expect.objectContaining({
        tools,
        messages: [system, { role: 'user', content }],
      }),
    }));
    expect(content).toHaveLength(2);
    expect(events).toContainEqual({ type: 'content_delta', data: { delta: 'Blue' } });
  });

  it('should convert image content parts for Gemini request input', async () => {
    const { buildGeminiRequestBody } = await import('../../src/services/llm-runtime');

    const body = buildGeminiRequestBody({
      model: 'gemini-3.5-flash',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'Describe this' },
          { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ==' } },
        ],
      }] as never,
    });

    expect(body.contents).toEqual([
      {
        role: 'user',
        parts: [
          { text: 'Describe this' },
          { inlineData: { mimeType: 'image/jpeg', data: '/9j/4AAQSkZJRgABAQ==' } },
        ],
      },
    ]);
  });

  it('should convert image content parts for Anthropic message input', async () => {
    const { providerRegistry } = await import('../../src/services/provider-registry');
    const provider = providerRegistry.requireProvider('anthropic');
    let capturedRequest: unknown;
    vi.spyOn(provider, 'streamGenerate').mockImplementation(async (request) => {
      capturedRequest = request;
      return (async function* () {
        yield { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Image received' }, index: 0 };
        yield { type: 'message_stop' };
      })();
    });

    const { callLLMStream } = await import('../../src/services/llm-runtime');

    await collectStreamEvents(
      callLLMStream({
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'Describe this' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
          ],
        }] as never,
        providerId: 'anthropic',
        model: 'claude-opus-4-8',
      }),
    );

    const requestOptions = (capturedRequest as { requestOptions?: { messages?: Array<{ content?: unknown }> } }).requestOptions;
    expect(requestOptions?.messages?.[0]?.content).toEqual([
      { type: 'text', text: 'Describe this' },
      {
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' },
      },
    ]);
  });

  it('should reject image input before provider dispatch when the selected model is text-only', async () => {
    const { providerRegistry } = await import('../../src/services/provider-registry');
    const provider = providerRegistry.requireProvider('cohere');
    const streamGenerate = vi.spyOn(provider, 'streamGenerate');
    const { callLLMStream } = await import('../../src/services/llm-runtime');

    await expect(
      collectStreamEvents(
        callLLMStream({
          messages: [{
            role: 'user',
            content: [
              { type: 'text', text: 'Describe this' },
              { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
            ],
          }] as never,
          providerId: 'cohere',
          model: 'command-a-03-2025',
        }),
      ),
    ).rejects.toThrow('Image input is unsupported for cohere:command-a-03-2025');
    expect(streamGenerate).not.toHaveBeenCalled();
  });

  it('delegates one canonical gateway stream to the current provider egress', async () => {
    const [{ normalizeGatewayIngress }, { createApplicationGatewayRoutePlane }] = await Promise.all([
      import('../../../packages/llm-gateway/src/index'),
      import('../../src/services/llm-runtime/gateway-route-plane'),
    ]);
    const generate = vi.fn();
    const stream = vi.fn(async () => (async function* () {
      yield { type: 'content_delta' as const, data: { delta: 'one' } };
      yield { type: 'done' as const, data: { finishReason: 'stop' as const } };
    })());
    const plane = createApplicationGatewayRoutePlane({ dispatch: { generate, stream } });
    const subject = { principalRef: 'user-1', ownerScopeRef: 'workspace-1:user-1' };
    const route = {
      requestedModel: 'gpt-5.6-terra', requiredCapabilities: ['streaming' as const],
      workspaceId: 'workspace-1', affinityKey: 'stream-request-1',
    };
    const canonical = normalizeGatewayIngress('openai-chat-completions', {
      model: 'gpt-5.6-terra', stream: true,
      messages: [{ role: 'user', content: 'hello' }],
    });
    await plane.shadowRouteIntent({
      cost: {
        tenantId: 'tenant-1', workspaceId: 'workspace-1', principalId: 'user-1',
        source: 'test', correlationId: 'stream-request-1',
      },
      subject, canonical, route,
    });
    const plan = await plane.planner.plan(subject, route);
    const attempt = await plane.planner.prepareAttempt(
      subject, plan.planRef, plan.candidateRefs[0]!, 'stream-request-1', 0,
    );
    const events: Array<{ type: string }> = [];
    for await (const event of await attempt.stream(canonical.request)) events.push(event);

    expect(events.map((event) => event.type)).toEqual(['content_delta', 'done']);
    expect(stream).toHaveBeenCalledOnce();
    expect(generate).not.toHaveBeenCalled();
  });
});
