// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { createLlmMesh, createProviderRegistry, MistralAdapter, MistralRuntimeClient } from '@sentropic/llm-mesh';
import { createLlmMeshFacade } from '@sentropic/llm-mesh/facade';
import { EncryptedFileKeyring } from '@sentropic/llm-mesh/node';
import { stubGatewayConfig } from '@sentropic/llm-gateway';
import { startGatewayHost } from '@sentropic/llm-gateway/node';
import { launchContract, MISTRAL_TRANSPORT, OWNER } from './policy.js';

export async function startStpModelService(stateDir: string, providerFetch?: typeof fetch) {
  const keyring = new EncryptedFileKeyring(join(stateDir, 'keyring'), { strictFiles: true });
  const mesh = createLlmMeshFacade({ mode: 'cli', keyring,
    configResolver: { async resolveConfig() { throw new Error('stp requires a direct API key'); } } });
  const runtime = createLlmMesh({ registry: createProviderRegistry([
    new MistralAdapter({ client: new MistralRuntimeClient({
      fetch: (url, init) => (providerFetch ?? fetch)(url, { ...init, redirect: 'error' }), originator: 'sentropic-stp', userAgent: '@sentropic/cluster-mesh stp',
    }) }),
  ]) });
  const listAccounts = async () => (await mesh.listAccounts({ ownerScope: OWNER }))
    .filter(({ providerId }) => providerId === MISTRAL_TRANSPORT);
  // Readiness runs after the gateway has claimed its exclusive writer lock.
  let unlocked: Promise<void> | undefined;
  const host = await startGatewayHost({
    stateDir, listen: { host: '127.0.0.1', port: 0 },
    async prepareHost() {
      const endpoint = join(stateDir, 'endpoint'), info = lstatSync(endpoint, { throwIfNoEntry: false });
      if (!info) return;
      if (!info.isFile() || info.uid !== process.getuid?.() || info.nlink !== 1 || (info.mode & 0o7777) !== 0o600) {
        throw new Error('The stp endpoint must be private');
      }
      await unlink(endpoint);
    },
    mesh: {
      ownerScopeRef: OWNER, keyring,
      unlockKeyring: () => unlocked ??= (async () => {
        if (!await keyring.getSecret('gateway/state-dek')) {
          const initialized = lstatSync(join(stateDir, '.initialized'), { throwIfNoEntry: false });
          if (initialized) throw new Error('The stp gateway state key is missing');
          await keyring.setSecret('gateway/state-dek', randomBytes(32).toString('hex'));
        }
      })(),
      accounts: {
        listAccounts,
        importMistralKey: (apiKey, expiresAt) => mesh.importDirectApiKey(MISTRAL_TRANSPORT, apiKey, OWNER, expiresAt),
        async removeMistralKey() {
          for (const { accountId } of await listAccounts()) await mesh.removeAccount(accountId, { ownerScope: OWNER });
        },
      },
      async authorizeRoutingContract(contract) {
        const expected = launchContract(await listAccounts());
        if (!expected || contract.ownerScopeRef !== OWNER || contract.rotateAccounts ||
            contract.mapping?.contentSha256 !== expected.mapping?.contentSha256 ||
            contract.exactModels.some((id) => !expected.exactModels.includes(id)) ||
            contract.authorizedAccountRefs.some((id) => !expected.authorizedAccountRefs.includes(id))) {
          throw new Error('The stp routing contract is not authorized');
        }
      },
      createRoutePlanner: (options) => mesh.createRoutePlanner(runtime, options),
      resolveOwner: (caller, context) => ({
        ownerScopeRef: OWNER, tenantId: OWNER, principalId: OWNER,
        workspaceId: caller.workspaceRef, source: 'stp', correlationId: context.requestId,
      }),
      gateway: {
        config: stubGatewayConfig,
        routeMetering: { settleRoute: () => undefined },
      },
    },
  });
  if ((await host.readiness()).ready) return host;
  await host.stop();
  throw new Error('The stp model service is unavailable');
}
