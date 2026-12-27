// SPDX-License-Identifier: Apache-2.0
import type { ModelAccess, ModelRow } from '../types.js';
import { TEXTS } from '../terminal/texts.js';
import { createGateway, ModelProblem, type Gateway, type GatewayOptions } from './gateway.js';

export interface Models extends ModelAccess {
  find(id: string): Promise<ModelRow | null>;
  importKey(apiKey: string): Promise<void>;
}

export interface ModelsOptions extends GatewayOptions {
  readonly gateway?: Gateway;
}

export function createModels(options: ModelsOptions): Models {
  const gateway = options.gateway ?? createGateway(options);
  const models: Models = {
    ensure: () => gateway.ensure(),
    stop: () => gateway.stop(),
    importKey: (apiKey) => gateway.importKey(apiKey),
    async models() {
      const { directModels, MISTRAL_TRANSPORT, directToolCalls } = await import('./policy.js');
      const accounts = await gateway.accounts();
      const account = accounts.find(({ providerId }) => providerId === MISTRAL_TRANSPORT);
      const needsKey = !account || account.status === 'reauth_required';
      const inventory = new Set<string>();
      if (account) {
        const { endpoint, token } = await gateway.ensure();
        const response = await fetch(`${endpoint}/v1/models`, { headers: { 'x-api-key': token },
          redirect: 'error', signal: AbortSignal.timeout(10_000) });
        if (!response.ok) throw new ModelProblem(TEXTS.modelsUnreadable);
        const body = await response.json().catch(() => null) as { data?: unknown } | null;
        if (!Array.isArray(body?.data)) throw new ModelProblem(TEXTS.modelsUnreadable);
        for (const model of body.data) {
          if (model?.owned_by === 'mistral' && typeof model.id === 'string') inventory.add(model.id);
        }
      }
      return directModels.map(({ modelId, providerId, capabilities }): ModelRow => ({
        id: modelId, provider: providerId, contextWindow: capabilities.contextWindowTokens ?? 128_000,
        maxOutput: capabilities.maxOutputTokens ?? null,
        ...(inventory.has(modelId) ? { state: directToolCalls(capabilities.tools.support) ? 'ready' : 'answers' }
          : needsKey ? { state: 'login', note: TEXTS.keyNeeded } : { state: 'down',
            note: account.status === 'cooldown' ? TEXTS.keyCooldown : TEXTS.notOffered }),
      }));
    },
    async find(id) { return (await models.models()).find((row) => row.id === id) ?? null; },
  };
  return models;
}

export { ModelProblem } from './gateway.js';
