export type RemoteTier = 'preprod' | 'prod';
export type RemoteMeshId = 'remote-preprod' | 'remote-prod';

/** The Remote sites of Sentropic. No dependency here: the workstation reads this list too. */
export const TIER_SPECS: Readonly<Record<RemoteTier, {
  readonly meshId: RemoteMeshId;
  readonly publicOrigin: string;
  readonly trunkEndpoint: string;
}>> = {
  preprod: {
    meshId: 'remote-preprod',
    publicOrigin: 'https://preprod.remote.sent-tech.ca',
    trunkEndpoint: 'wss://preprod.remote.sent-tech.ca/trunk/v1',
  },
  prod: {
    meshId: 'remote-prod',
    publicOrigin: 'https://remote.sent-tech.ca',
    trunkEndpoint: 'wss://remote.sent-tech.ca/trunk/v1',
  },
};

/** The public origin of a listed site, or nothing. */
export function listedRemoteOrigin(site: { readonly meshId: string; readonly endpoint: string }): string | undefined {
  return Object.values(TIER_SPECS).find((tier) => tier.meshId === site.meshId && tier.trunkEndpoint === site.endpoint)?.publicOrigin;
}
