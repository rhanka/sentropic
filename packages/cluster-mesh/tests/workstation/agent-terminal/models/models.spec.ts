// SPDX-License-Identifier: Apache-2.0
import type { AccountPublic } from '@sentropic/llm-mesh/enrollment';
import { afterEach, expect, it, vi } from 'vitest';
import { createModels } from '../../../../src/workstation/agent-terminal/models/index.js';
import { connectionText, TEXTS } from '../../../../src/workstation/agent-terminal/terminal/texts.js';

vi.mock(import('../../../../src/workstation/agent-terminal/models/policy.js'), async (original) => {
  const policy = await original();
  const sample = policy.directModels.find(({ modelId }) => modelId === 'mistral-medium-3.5')!;
  return { ...policy, directModels: [...policy.directModels, { ...sample, modelId: 'mistral-test-no-tools',
    capabilities: { ...sample.capabilities, tools: { ...sample.capabilities.tools, support: 'unsupported' as const } },
  }] };
});

afterEach(() => vi.unstubAllGlobals());

it('reports the status of direct Mistral models from account state and authenticated inventory', async () => {
  let account: AccountPublic | undefined;
  const setStatus = (status: AccountPublic['status']) => {
    account = { accountId: 'synthetic', providerId: 'mistral-key', label: 'Test account', status } as AccountPublic;
  };
  const offered = 'mistral-medium-3.5', plain = 'mistral-test-no-tools';
  const inventory = vi.fn<typeof fetch>(async () => Response.json({ data: [] }));
  vi.stubGlobal('fetch', inventory);
  const ensure = vi.fn(async () => ({ endpoint: 'http://127.0.0.1:1', token: 'synthetic' }));
  const models = createModels({ folder: '/synthetic-workspace', stateDir: '/synthetic-state', idleMs: 200,
    gateway: { removeKey: async () => {}, ensure, accounts: async () => account ? [account] : [], stop: async () => {}, importKey: async () => {} } });
  expect(await models.find(offered)).toMatchObject({ state: 'login', note: TEXTS.keyNeeded });
  expect(ensure).not.toHaveBeenCalled();
  setStatus('reauth_required');
  expect(await models.find(offered)).toMatchObject({ state: 'login', note: connectionText().refused });
  setStatus('cooldown');
  expect(await models.find(offered)).toMatchObject({ state: 'down', note: TEXTS.keyCooldown });
  setStatus('active');
  expect(await models.find(offered)).toMatchObject({ state: 'down', note: TEXTS.notOffered });
  inventory.mockImplementationOnce(async () => Response.json({ data: [
    { id: offered, owned_by: 'foreign' },
  ] }));
  expect(await models.find(offered)).toMatchObject({ state: 'down' });
  inventory.mockImplementationOnce(async () => Response.json({ data: [
    { id: offered, owned_by: 'mistral' },
    { id: plain, owned_by: 'mistral' },
  ] }));
  const rows = await models.models();
  expect(rows.find(({ id }) => id === offered)).toMatchObject({ state: 'ready' });
  expect(rows.find(({ id }) => id === plain)).toMatchObject({ state: 'answers' });
  expect(inventory.mock.calls.at(-1)).toEqual(['http://127.0.0.1:1/v1/models', expect.objectContaining({
    headers: { 'x-api-key': 'synthetic' }, redirect: 'error',
  })]);
  inventory.mockImplementationOnce(async () => new Response(null, { status: 503 }));
  await expect(models.models()).rejects.toThrow(TEXTS.modelsUnreadable);
  inventory.mockImplementationOnce(async () => new Response('Invalid JSON'));
  await expect(models.models()).rejects.toThrow(TEXTS.modelsUnreadable);
  inventory.mockResolvedValueOnce(new Response(null, { status: 401 }));
  expect(await models.find(offered)).toMatchObject({ state: 'login' });
});

it('verifies keys with Mistral before persisting them', async () => {
  const importKey = vi.fn(async (_key: string) => {});
  const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 })).mockResolvedValueOnce(Response.json({ data: [] }));
  vi.stubGlobal('fetch', fetch);
  const models = createModels({ folder: '/work', stateDir: '/state', idleMs: 0, gateway: {
    importKey, removeKey: async () => {}, accounts: async () => [], ensure: async () => ({ endpoint: '', token: '' }), stop: async () => {},
  } });
  await expect(models.importKey('wrong')).rejects.toThrow('HTTP 403');
  await expect(models.importKey('offline')).rejects.toThrow('HTTP 503');
  expect(importKey).not.toHaveBeenCalled();
  await models.importKey(' good ');
  expect(importKey.mock.calls).toEqual([['good', undefined, undefined]]);
  expect(fetch).toHaveBeenLastCalledWith('https://api.mistral.ai/v1/models',
    expect.objectContaining({ headers: { authorization: 'Bearer good' }, redirect: 'error' }));
});
