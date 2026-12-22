// The owner's act that lets the text of one CLI reach the model provider of
// another (engram ruling D6). Without a record, with a damaged one or for a
// CLI it does not name, a reader gets references only.
//
// Known limit: the host knows which CLI calls, by its token, but not which model
// that CLI runs. The model reference therefore names the declared provider and
// says that the model is undeclared.
import { createHash } from 'node:crypto';
import { canonicalizeMemoryJcs } from '../engram-memory/codec.js';
import type { SessionReaderFactsV1 } from '../memory/session-binding.js';
import type { KnownMemoryCli, MemoryCli } from './wire.js';

export const CONTENT_AUTHORIZATION_SCHEMA = 'sentropic.memory-content-authorization/v1';

/** The provider of the CLIs that have one. Any other CLI must name its own at the enrolment. */
const PROVIDERS: Readonly<Record<KnownMemoryCli, string>> = Object.freeze({
  claude: 'anthropic', codex: 'openai', muse: 'meta', vibe: 'mistral', agy: 'google',
});
export const defaultProviderOf = (cli: MemoryCli): string | undefined =>
  Object.hasOwn(PROVIDERS, cli) ? PROVIDERS[cli as KnownMemoryCli] : undefined;

const PROVIDER = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const isProviderId = (value: unknown): value is string => typeof value === 'string' && PROVIDER.test(value);

export interface AuthorizedReaderV1 {
  readonly cli: MemoryCli;
  readonly provider: string;
  readonly acceptedAt: string;
}
export interface ContentAuthorizationV1 {
  readonly schemaVersion: typeof CONTENT_AUTHORIZATION_SCHEMA;
  readonly workspaceId: string;
  readonly readers: readonly AuthorizedReaderV1[];
  readonly digest: `sha256:${string}`;
}

const digestOf = (workspaceId: string, readers: readonly AuthorizedReaderV1[]): `sha256:${string}` =>
  `sha256:${createHash('sha256').update(canonicalizeMemoryJcs({ schemaVersion: CONTENT_AUTHORIZATION_SCHEMA, workspaceId,
    readers: readers.map(({ cli, provider, acceptedAt }) => ({ cli, provider, acceptedAt })) }), 'utf8').digest('hex')}`;

/** Record who may read the text. It replaces the record as a whole. */
export const authorizeContent = (workspaceId: string, readers: readonly AuthorizedReaderV1[]): ContentAuthorizationV1 => {
  const sorted = [...readers].sort((a, b) => (a.cli < b.cli ? -1 : 1));
  return Object.freeze({ schemaVersion: CONTENT_AUTHORIZATION_SCHEMA, workspaceId, readers: sorted, digest: digestOf(workspaceId, sorted) });
};

/** The readers of a record that is whole and belongs to this workspace; none otherwise. */
export const authorizedReaders = (record: ContentAuthorizationV1 | undefined, workspaceId: string): readonly AuthorizedReaderV1[] => {
  try {
    if (record?.schemaVersion !== CONTENT_AUTHORIZATION_SCHEMA || record.workspaceId !== workspaceId || !Array.isArray(record.readers)
      || record.digest !== digestOf(workspaceId, record.readers)) return [];
    return record.readers.filter((reader: AuthorizedReaderV1) => isProviderId(reader.provider));
  } catch {
    return [];
  }
};

const CLOSED: SessionReaderFactsV1 = Object.freeze({ readerIsLocal: false, readerContentAuthorized: false });

/** The reader facts of one CLI for `buildSessionContextBinding`. Closed unless the owner named this CLI. */
export const readerFactsFor = (record: ContentAuthorizationV1 | undefined, workspaceId: string, cli: MemoryCli): SessionReaderFactsV1 => {
  const reader = authorizedReaders(record, workspaceId).find((entry) => entry.cli === cli);
  return reader === undefined || record === undefined ? CLOSED : Object.freeze({
    readerModelRef: `${reader.provider}:undeclared`, readerIsLocal: false, readerContentAuthorized: true, contentPolicyDigest: record.digest });
};
