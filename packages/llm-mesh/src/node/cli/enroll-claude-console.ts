import { enrollClaudeConsole, type ClaudeConsoleOptions } from '../claude-console-account.js';
import { ClaudeConsoleError } from '../claude-console-ant.js';
import { createClaudeConsoleMesh } from '../claude-console-mesh.js';
import { NativeMessagesUpstreamError } from '../../native-messages.js';
import type { ReasoningEffort } from '../../generation.js';
import {
  defaultWriters, EXIT_CODES, fail, resolveMasterKey, type EnrollCliDeps, type ParsedArgs,
} from './enroll-args.js';

export const runClaudeConsole = async (args: ParsedArgs, deps: EnrollCliDeps): Promise<number> => {
  const writers = deps.writers ?? defaultWriters();
  if (!args.keyringDir || !args.ownerScope?.trim() || !args.workspaceId || !/^wrkspc_[a-zA-Z0-9]+$/.test(args.workspaceId)
    || !args.acceptWorkspaceBilling || args.fromAgy || args.credentialStdin || args.oauthPaste || args.createAccount) {
    return fail(writers, EXIT_CODES.usage,
      'Claude Console requires --keyring-dir, --owner-scope, --workspace-id wrkspc_... and --accept-workspace-billing');
  }
  const { key, error } = resolveMasterKey(args.keyringKeyEnv, deps.env ?? process.env);
  if (!key) return fail(writers, EXIT_CODES.keyringKey, error ?? 'missing key');
  const options: ClaudeConsoleOptions = {
    keyringDir: args.keyringDir, masterKey: key, ownerScope: args.ownerScope,
    workspaceId: args.workspaceId, acceptWorkspaceBilling: true,
  };
  try {
    if (args.command === 'probe') {
      const mesh = createClaudeConsoleMesh({ ...options, accountId: args.account!, fetch: deps.fetchFn });
      const started = Date.now();
      const response = await mesh.generate({
        providerId: 'anthropic', modelId: args.model ?? 'claude-sonnet-5',
        messages: [{ role: 'user', content: 'Reply with OK.' }],
        reasoning: { effort: (args.effort ?? 'low') as ReasoningEffort }, maxOutputTokens: 16,
      });
      writers.out(JSON.stringify({
        status: 'ok', latencyMs: Date.now() - started, modelId: response.modelId, effort: args.effort ?? 'low',
        finishReason: response.finishReason, usage: response.usage,
      }));
      return EXIT_CODES.ok;
    }
    writers.err('Approve sign-in in your local browser. Claude Console API usage is billed to the workspace.');
    writers.out(JSON.stringify(await enrollClaudeConsole(options)));
    return EXIT_CODES.ok;
  } catch (error) {
    if (args.command === 'probe') {
      if (error instanceof ClaudeConsoleError) {
        return fail(writers, error.reason === 'binding' ? EXIT_CODES.accountNotFound : EXIT_CODES.probeFailed, error.message);
      }
      const suffix = error instanceof NativeMessagesUpstreamError ? ' (status ' + error.status + ')' : '';
      return fail(writers, EXIT_CODES.probeFailed, 'Claude Console probe failed' + suffix);
    }
    return fail(writers, EXIT_CODES.enrollmentFailed,
      error instanceof ClaudeConsoleError ? error.message : 'Claude Console sign-in failed');
  }
};
