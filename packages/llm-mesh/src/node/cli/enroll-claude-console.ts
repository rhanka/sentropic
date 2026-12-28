import { enrollClaudeConsole, type ClaudeConsoleOptions } from '../claude-console-account.js';
import { ClaudeConsoleError } from '../claude-console-ant.js';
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
    writers.err('Approve sign-in in your local browser. Claude Console API usage is billed to the workspace.');
    writers.out(JSON.stringify(await enrollClaudeConsole(options)));
    return EXIT_CODES.ok;
  } catch (error) {
    return fail(writers, EXIT_CODES.enrollmentFailed,
      error instanceof ClaudeConsoleError ? error.message : 'Claude Console sign-in failed');
  }
};
