// SPDX-License-Identifier: Apache-2.0
export type Env = Readonly<Record<string, string | undefined>>;

/** What another agent or session put there would give its identity to our child programs. */
const FOREIGN = /^(H2A_|CLAUDE|CODEX_|GEMINI_CLI|REMOTE_|SESSION_ID$|SESSION_WORKSPACE_ID$)/;
export const ownEnvironment = (env: Env): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(env).filter(([name]) => !FOREIGN.test(name)));
