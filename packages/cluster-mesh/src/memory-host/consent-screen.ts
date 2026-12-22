// What the owner reads before he types the code: the whole result of the act,
// not only what he asked for. A CLI enrolled earlier keeps its access and its
// right to the text, so it is on the screen too.
import { authorizedReaders } from './content-authorization.js';
import type { EnrolledWorkspaceV1 } from './registry.js';
import type { MemoryCli } from './wire.js';

export interface CheckedClient { readonly cli: MemoryCli; readonly provider?: string; readonly text: boolean }
/** A CLI that this act does not name and that still has access after it. */
export interface KeptClient extends CheckedClient { readonly expiresAt: string }

export const keptAccess = (current: EnrolledWorkspaceV1 | undefined, named: readonly CheckedClient[], at: Date): readonly KeptClient[] => {
  if (current === undefined) return [];
  const readers = authorizedReaders(current.content, current.workspaceId);
  return current.clients
    .filter(({ cli, revokedAt, expiresAt }) => revokedAt === undefined && Date.parse(expiresAt) > at.getTime() && !named.some((client) => client.cli === cli))
    .map(({ cli, expiresAt }) => {
      const provider = readers.find((reader) => reader.cli === cli)?.provider;
      return { cli, expiresAt, text: provider !== undefined, ...(provider === undefined ? {} : { provider }) };
    });
};

const receives = (text: boolean): string => (text ? 'receives the TEXT recorded by the other CLIs' : 'receives references only, no text of the other CLIs');

export const consentScreen = (act: { readonly root: string; readonly clients: readonly CheckedClient[]; readonly kept: readonly KeptClient[];
  readonly mandateDays: number; readonly retentionDays: number; readonly code: string }): string => [
  '', `[memory] Record the sessions of this workspace: ${act.root}`,
  '  Recorded: your requests, your answers in dialogs, and the final answers of the CLIs below.',
  '  Known secret formats are masked. A password typed as an ordinary word is not recognised.',
  `  Kept ${act.retentionDays} days. Access of the CLIs: ${act.mandateDays} days.`, '',
  ...act.clients.map(({ cli, provider, text }) => `  - ${cli} (provider: ${provider ?? 'undeclared'}): ${receives(text)}`),
  ...act.kept.map(({ cli, provider, text, expiresAt }) =>
    `  - ${cli} (kept, access ends ${expiresAt}${provider === undefined ? '' : `, provider: ${provider}`}): ${receives(text)}`),
  '', '  Run this in your own terminal, not inside a CLI session.', '  Any program running under your account can read the recorded sessions.',
  '', '  Press Enter (or anything else) to REFUSE: nothing is written.', `  To ACCEPT, type the displayed code exactly: ${act.code}`, '> ',
].join('\n');
