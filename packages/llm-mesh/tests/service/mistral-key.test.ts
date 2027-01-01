// SPDX-License-Identifier: Apache-2.0
import { expect, it } from 'vitest';
import { MistralKeyEnrollmentProvider } from '../../src/enrollment/mistral-key.js';
import { createLlmMeshFacade } from '../../src/service/facade.js';
import { InMemoryKeyring } from '../../src/node/keyring/in-memory-keyring.js';

it('stores and replaces a direct Mistral key in its owner-scoped account', async () => {
  const keyring = new InMemoryKeyring();
  const newFacade = () => createLlmMeshFacade({ mode: 'cli', keyring,
    configResolver: { resolveConfig: async () => { throw new Error('No vendor configuration'); } } });
  const key = 'synthetic-direct-key';
  const first = await newFacade().importDirectApiKey('mistral-key', key, 'owner-a');
  const accounts = await newFacade().listAccounts({ ownerScope: 'owner-a' });
  expect(accounts).toMatchObject([{ accountId: first.accountId, providerId: 'mistral-key', status: 'active' }]);
  expect(JSON.stringify(accounts)).not.toContain(key);
  expect(await newFacade().listAccounts({ ownerScope: 'owner-b' })).toEqual([]);
  const replacement = await newFacade().importDirectApiKey('mistral-key', 'replacement-key', 'owner-a');
  expect(replacement.accountId).toBe(first.accountId);
  expect(await keyring.getSecret(`sentropic-llm-mesh:${first.accountId}:envelope`)).toContain('replacement-key');
  await expect(newFacade().importDirectApiKey('mistral-key', 'invalid\nkey', 'owner-a')).rejects.toThrow('Invalid Mistral API key');
  await expect(new MistralKeyEnrollmentProvider().refresh()).rejects.toThrow('Re-enter the Mistral API key');
});
