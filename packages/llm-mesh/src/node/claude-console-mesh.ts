import { AnthropicAdapter } from '../adapters.js';
import { getProviderProfile, listModelProfilesByProvider } from '../catalog.js';
import { createLlmMesh, type LlmMesh } from '../mesh.js';
import { createProviderRegistry } from '../registry.js';
import { ClaudeDirectRuntimeClient } from '../transport/claude-direct-runtime-client.js';
import { acquireClaudeConsole, type ClaudeConsoleOptions } from './claude-console-account.js';

export interface ClaudeConsoleMeshOptions extends ClaudeConsoleOptions {
  accountId: string;
  fetch?: typeof fetch;
}

/** A local, single-account mesh. Explicit billing consent never enables global routing. */
export function createClaudeConsoleMesh(options: ClaudeConsoleMeshOptions): LlmMesh {
  const binding = { ...options, masterKey: Uint8Array.from(options.masterKey) };
  const client = new ClaudeDirectRuntimeClient({
    acceptWorkspaceBilling: binding.acceptWorkspaceBilling,
    fetch: binding.fetch,
    acquire: signal => acquireClaudeConsole(binding, binding.accountId, signal),
  });
  const profile = getProviderProfile('anthropic');
  const auth = { tokenSources: [], accountTransports: ['claude-console'] } as const;
  const adapter = new AnthropicAdapter({
    client,
    provider: { ...profile, capabilities: { ...profile.capabilities, auth } },
    models: listModelProfilesByProvider('anthropic').map(model => ({
      ...model, capabilities: { ...model.capabilities, auth },
    })),
    validateAuth: source => source
      ? { ok: false, message: 'Cannot override a bound Claude Console account' }
      : { ok: true },
  });
  return createLlmMesh({ registry: createProviderRegistry([adapter]) });
}
