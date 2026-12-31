import { createDirectAccounts, DirectAccountUnavailableError } from '../direct-accounts.js';
import type { ReasoningEffort } from '../../generation.js';
import { readPastedOAuthCallback } from './oauth-paste.js';
import {
  defaultWriters, EXIT_CODES, fail, isDirectProvider, resolveMasterKey, type EnrollCliDeps, type ParsedArgs,
} from './enroll-args.js';

export const runDirectAccount = async (args: ParsedArgs, deps: EnrollCliDeps): Promise<number> => {
  const writers = deps.writers ?? defaultWriters();
  const env = deps.env ?? process.env;
  if (!args.keyringDir || !args.ownerScope?.trim() || !isDirectProvider(args.provider)
    || args.fromAgy || args.credentialStdin || args.oauthPaste || args.createAccount) {
    return fail(writers, EXIT_CODES.usage, 'Use --keyring-dir and --owner-scope with browser enrollment');
  }
  const { key, error } = resolveMasterKey(args.keyringKeyEnv, env);
  if (!key) return fail(writers, EXIT_CODES.keyringKey, error ?? 'missing key');
  const claude = args.provider === 'claude-code';
  let accounts;
  try {
    accounts = createDirectAccounts({
      keyringDir: args.keyringDir, masterKey: key, ownerScope: args.ownerScope, fetch: deps.fetchFn,
      ...(claude ? { provider: 'claude-code', clientId: env.SENTROPIC_CLAUDE_OAUTH_CLIENT_ID ?? '' }
        : { provider: 'mistral-vibe' }),
    });
  } catch {
    return fail(writers, EXIT_CODES.usage, 'Set SENTROPIC_CLAUDE_OAUTH_CLIENT_ID to a dedicated authorized client ID');
  }
  try {
    if (args.command === 'enroll') {
      const receipt = await accounts.enroll(async ({ url, expiresAt }) => {
        writers.out(JSON.stringify({ authorizationUrl: url, expiresAt }));
        if (claude) {
          writers.err('Open the URL in your browser and return code#state on stdin. Input is hidden.');
          const { code, state } = await readPastedOAuthCallback(deps.stdin, deps.oauthPasteTimeoutMs, true);
          return code + '#' + state;
        }
      });
      writers.out(JSON.stringify(receipt));
    } else {
      const started = Date.now();
      const effort = (args.effort ?? 'low') as ReasoningEffort;
      const response = await accounts.mesh(args.account!).generate({
        providerId: claude ? 'anthropic' : 'mistral', modelId: args.model,
        messages: [{ role: 'user', content: 'Reply with OK.' }], reasoning: { effort }, maxOutputTokens: 16,
      });
      writers.out(JSON.stringify({
        status: 'ok', latencyMs: Date.now() - started, modelId: response.modelId, effort,
        finishReason: response.finishReason, usage: response.usage,
      }));
    }
    return EXIT_CODES.ok;
  } catch (error) {
    if (error instanceof DirectAccountUnavailableError) return fail(writers, EXIT_CODES.accountNotFound, error.message);
    if (args.command === 'enroll') return fail(writers, EXIT_CODES.enrollmentFailed, 'Browser enrollment failed');
    const status = (error as { status?: unknown })?.status;
    return fail(writers, EXIT_CODES.probeFailed, 'Probe failed' + (typeof status === 'number' ? ' (status ' + status + ')' : ''));
  }
};
