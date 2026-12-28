import { ClaudeCodeEnrollmentProvider, claudeDirectProfile } from '../enrollment/claude-code.js';
import { MistralVibeEnrollmentProvider } from '../enrollment/mistral-vibe.js';
import { LocalAccountTransportService } from '../service/local-account-transport-service.js';
import { EncryptedFileKeyring } from './keyring/encrypted-file-keyring.js';

export type DirectAccountOptions = {
  keyringDir: string;
  masterKey: Uint8Array;
  ownerScope: string;
  fetch?: typeof fetch;
} & ({ provider: 'claude-code'; clientId: string } | { provider: 'mistral-vibe' });

function openDirectAccounts(options: DirectAccountOptions) {
  const { provider, ownerScope, keyringDir, masterKey, fetch: fetchFn } = options;
  if (!ownerScope?.trim() || !keyringDir?.trim() || !['claude-code', 'mistral-vibe'].includes(provider)) {
    throw new Error('A provider, owner scope and encrypted keyring directory are required');
  }
  const keyring = new EncryptedFileKeyring(keyringDir, Buffer.from(masterKey));
  const profile = options.provider === 'claude-code' ? claudeDirectProfile(options.clientId) : undefined;
  const configResolver = { resolveConfig: async () => profile ?? {} };
  const enrollment = profile
    ? new ClaudeCodeEnrollmentProvider({ configResolver, fetchFn })
    : new MistralVibeEnrollmentProvider({ fetchFn });
  const service = new LocalAccountTransportService(keyring, new Map([[provider, enrollment]]), configResolver);
  return { service, keyring, profile };
}
