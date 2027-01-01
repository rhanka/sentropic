import { describe, expect, it } from 'vitest';
import { createSentropicOAuthAssistants } from '../../../src/routes/auth/oauth';

const PRODUCTS = JSON.stringify([
  { name: 'Pages', resource: 'https://pages.example.test/mcp', scopes: ['pages:artifacts:read'] },
]);

describe('sign-in service assistant settings', () => {
  it('defaults to open when configured with products and needs both settings to permit registration', () => {
    expect(createSentropicOAuthAssistants(undefined, PRODUCTS).enabled).toBe(true);
    expect(createSentropicOAuthAssistants('open', '[]').enabled).toBe(false);
    expect(createSentropicOAuthAssistants('open', '  ').enabled).toBe(false);
    expect(createSentropicOAuthAssistants('closed', PRODUCTS).enabled).toBe(false);
  });

  it.each(['open,!blocked.example', 'approved.example', ''])('rejects the unsupported mode %s', (mode) => {
    expect(() => createSentropicOAuthAssistants(mode, PRODUCTS)).toThrow(/OAUTH_ASSISTANTS/u);
  });

  it.each(['invalid', '{}', '[{"name":"Pages"}]',
    '[{"name":"Pages","resource":"http://localhost/mcp","scopes":["openid"]}]'])(
    'rejects an invalid product list at startup',
    (value) => expect(() => createSentropicOAuthAssistants('closed', value)).toThrow(/OAUTH_ASSISTANT_PRODUCTS_JSON/u),
  );
});
