/** The preprod tier as `tests/candidate/prepare.ts` read it from the render. */
export interface Tier {
  readonly origin: string;
  readonly issuer: string;
  readonly redirectUri: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly meshId: string;
  readonly tenantId: string;
  readonly ownerUserId: string;
  readonly nodeId: string;
}

export type RecordEvent = (t: string, fields?: Record<string, unknown>) => void;
