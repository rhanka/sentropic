// SPDX-License-Identifier: Apache-2.0
import type { AccountPublic } from '@sentropic/llm-mesh/enrollment';
import type { ModelAccess, ModelRow } from '../types.js';
import { accountNotice, connectionText, TEXTS } from '../terminal/texts.js';
import { createGateway, ModelProblem, type Gateway, type GatewayOptions } from './gateway.js';

export interface Models extends ModelAccess {
  find(id: string): Promise<ModelRow | null>;
  accounts?(): Promise<readonly AccountPublic[]>;
  importKey(apiKey: string, signal?: AbortSignal, expiresAt?: string): Promise<void>;
  removeKey(): Promise<void>;
}

export interface ModelsOptions extends GatewayOptions {
  readonly gateway?: Gateway;
}

export class KeyRefused extends ModelProblem {}

async function inventoryAt(url: string, headers: Record<string, string>, source: string, signal?: AbortSignal) {
  const request = new AbortController();
  const abort = () => request.abort();
  const timer = setTimeout(abort, 10_000);
  signal?.addEventListener('abort', abort, { once: true });
  try {
    signal?.throwIfAborted();
    const response = await fetch(url, { headers, redirect: 'error', signal: request.signal })
      .catch(() => { throw Object.assign(new ModelProblem(`${TEXTS.modelsUnreadable} Could not reach ${source}.`), { code: 'network' }); });
    if (response.status === 401 || response.status === 403) {
      throw new KeyRefused(`${source} refused the credentials (HTTP ${response.status}).`);
    }
    if (!response.ok) {
      throw Object.assign(new ModelProblem(`${TEXTS.modelsUnreadable} ${source} returned HTTP ${response.status}.`), { code: 'http', status: response.status });
    }
    const raw = await response.text()
      .catch(() => { throw Object.assign(new ModelProblem(`${TEXTS.modelsUnreadable} Could not reach ${source}.`), { code: 'network' }); });
    let body: { data?: unknown } | null = null;
    try { body = JSON.parse(raw) as { data?: unknown }; } catch { /* handled below */ }
    if (!Array.isArray(body?.data)) {
      throw Object.assign(new ModelProblem(`${TEXTS.modelsUnreadable} Invalid response from ${source}.`), { code: 'unreadable' });
    }
    return body.data;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

export function createModels(options: ModelsOptions): Models {
  const gateway = options.gateway ?? createGateway(options);
  const savedState = async (words: ReturnType<typeof connectionText>) => {
    const accounts = await gateway.accounts().catch(() => null);
    return !accounts ? words.saveUnknown : accountNotice(accounts[0], words, words.saveNone);
  };
  const models: Models = {
    ensure: () => gateway.ensure(),
    stop: () => gateway.stop(),
    accounts: () => gateway.accounts(),
    async removeKey() {
      try {
        await gateway.removeKey();
      } catch (cause) {
        const words = connectionText();
        throw new ModelProblem(`${connectionFailure(cause, { ...words, failed: words.removeFailed })} ${await savedState(words)}`, { cause });
      }
    },
    async importKey(apiKey, signal, expiresAt) {
      const key = apiKey.trim();
      if (!/^[!-~]{1,4096}$/.test(key)) throw new KeyRefused('Invalid Mistral API key.');
      // The gateway catalog reflects routing policy, so verify the key with Mistral before saving it.
      await inventoryAt('https://api.mistral.ai/v1/models', { authorization: `Bearer ${key}` }, 'Mistral', signal);
      signal?.throwIfAborted();
      try {
        await gateway.importKey(key, signal, expiresAt);
        signal?.throwIfAborted();
      } catch (cause) {
        const words = connectionText();
        throw new ModelProblem(`${connectionFailure(cause, words)} ${await savedState(words)}`, { cause });
      }
    },
    async models() {
      const { directModels, MISTRAL_TRANSPORT, directToolCalls } = await import('./policy.js');
      const accounts = await gateway.accounts();
      const account = accounts.find(({ providerId }) => providerId === MISTRAL_TRANSPORT);
      const words = connectionText();
      let needsKey = !account || account.status === 'reauth_required';
      const inventory = new Set<string>();
      if (account && !needsKey) {
        const { endpoint, token } = await gateway.ensure();
        try {
          for (const model of await inventoryAt(`${endpoint}/v1/models`, { 'x-api-key': token }, 'the gateway')) {
            if (model?.owned_by === 'mistral' && typeof model.id === 'string') inventory.add(model.id);
          }
        } catch (error) {
          if (!(error instanceof KeyRefused)) throw error;
          needsKey = true;
        }
      }
      return directModels.map(({ modelId, providerId, capabilities }): ModelRow => ({
        id: modelId, provider: providerId, contextWindow: capabilities.contextWindowTokens ?? 128_000,
        maxOutput: capabilities.maxOutputTokens ?? null,
        ...(inventory.has(modelId) ? { state: directToolCalls(capabilities.tools.support) ? 'ready' : 'answers' }
          : needsKey ? { state: 'login', note: accountNotice(account, words, TEXTS.keyNeeded, words.refused) } : { state: 'down',
            note: account?.status === 'cooldown' ? TEXTS.keyCooldown : TEXTS.notOffered }),
      }));
    },
    async find(id) { return (await models.models()).find((row) => row.id === id) ?? null; },
  };
  return models;
}

export function connectionFailure(error: unknown, words: ReturnType<typeof connectionText>) {
  if (error instanceof KeyRefused) return words.keyRefused;
  if (error === words.cancelled || error === words.expired) return error;
  const detail = error as { code?: unknown; status?: unknown } | null;
  const code = detail?.code;
  if (code === 'CONTROL-BUSY') return words.busy;
  if (code === 'http' && typeof detail?.status === 'number' && Number.isInteger(detail.status) && detail.status >= 100 && detail.status <= 599) {
    return words.http(detail.status);
  }
  if (code === 'network' || code === 'expired' || code === 'refused' || code === 'unreadable') return words[code];
  return words.failed;
}

export { ModelProblem } from './gateway.js';
