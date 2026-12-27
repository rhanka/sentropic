// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import type { EnrollmentProvider, PreparedCredential } from './contracts.js';

export class MistralKeyEnrollmentProvider implements EnrollmentProvider {
  async start(): Promise<never> { throw new Error('Import a Mistral API key to enroll'); }
  async complete(): Promise<never> { throw new Error('Import a Mistral API key to enroll'); }
  async resolve() { return { auth_type: 'api_key' }; }

  async importDirectApiKey(apiKey: string, ownerScope = ''): Promise<PreparedCredential> {
    const accessToken = apiKey.trim();
    if (!/^[!-~]{1,4096}$/.test(accessToken)) throw new Error('Invalid Mistral API key');
    const accountId = 'acct_mistral_key_' + createHash('sha256').update(ownerScope).digest('hex').slice(0, 32);
    return { accountId, accessToken, expiresAt: '', authClientConfigVersion: 'mistral-key-v1' };
  }

  async refresh(): Promise<never> { throw new Error('Re-enter the Mistral API key to refresh the account'); }
}
