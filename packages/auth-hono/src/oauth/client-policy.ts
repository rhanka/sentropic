import { validateRedirectUri } from './redirect-utils.js';
import type { OauthClientRecord } from './state-store-types.js';

/**
 * Maximum age of the last successful metadata-document check for a
 * provisioned (URL-stamped) client: provisioning runs daily, so a week of
 * slack still bounds how long a stale row can be spent.
 */
export const CLIENT_METADATA_MAX_STALENESS_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Revalidate a sealed request against the client's CURRENT row. Anything
 * checked at authorize time — redirect URI, scopes, resource — must still be
 * allowed now, so narrowing or withdrawing a client stops in-flight consent
 * states and authorization codes instead of minting under the old policy.
 * A document-provisioned client additionally needs a fresh document check.
 *
 * A row WITHOUT a metadata-document URL is a hand-registered static client:
 * it returns true immediately, so every existing sign-in (dynamic-port
 * loopback, `{callback-id}`, switch-off semantics) keeps its exact legacy
 * outcome. Only URL-stamped rows are revalidated, and their redirect check
 * reuses the authorize-time matcher (`validateRedirectUri`).
 */
export const isClientPolicyCurrent = (
  client: OauthClientRecord,
  input: {
    now: Date;
    redirectUri?: string | null;
    resource?: string | null;
    scope?: string;
  },
): boolean => {
  if (!client.clientMetadataDocumentUrl) return true;
  const checkedAt = client.clientMetadataCheckedAt;
  if (!checkedAt || input.now.getTime() - checkedAt.getTime() > CLIENT_METADATA_MAX_STALENESS_MS) {
    return false;
  }
  if (input.redirectUri && validateRedirectUri(client, input.redirectUri) !== null) return false;
  if (input.scope) {
    const allowed = new Set(client.allowedScopes);
    if (input.scope.split(/\s+/).filter(Boolean).some((scope) => !allowed.has(scope))) return false;
  }
  if (input.resource && !(client.resourceIndicators ?? []).includes(input.resource)) return false;
  return true;
};
