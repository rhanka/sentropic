import { describe, expect, it } from 'vitest';
import { parseClaudeCodeLine } from '../../src/node/claude-code-cli-wire.js';

const usageOf = (usage: unknown) => {
  const [outcome] = parseClaudeCodeLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', usage }));
  if (outcome?.type !== 'result') throw new Error('no result line');
  return outcome.result.usage;
};

describe('tokens of a Claude Code run', () => {
  it('should count the new, written and cached parts of the prompt as input', () => {
    expect(usageOf({ input_tokens: 5, cache_creation_input_tokens: 3426, cache_read_input_tokens: 649, output_tokens: 4 }))
      .toEqual({ inputTokens: 4080, outputTokens: 4 });
  });

  it('should keep the plain count when the run reports no cache', () => {
    expect(usageOf({ input_tokens: 3, output_tokens: 2 })).toEqual({ inputTokens: 3, outputTokens: 2 });
    expect(usageOf({ input_tokens: 3, cache_read_input_tokens: null, output_tokens: 2 })).toEqual({ inputTokens: 3, outputTokens: 2 });
  });

  it.each([-1, 1.5, '649', Number.MAX_SAFE_INTEGER])('should leave the input out when a cached part is %j', (part) => {
    expect(usageOf({ input_tokens: 3, cache_read_input_tokens: part, output_tokens: 2 })).toEqual({ outputTokens: 2 });
  });

  it('should give no count when the run reports none', () => {
    expect(usageOf(undefined)).toBeUndefined();
  });
});
