export type OAuthConsentDecision = 'approve' | 'deny';

export interface OAuthConsentDetails {
  clientName: string;
  redirectUri: string;
  scopes: string[];
  assistant?: { productName: string; returnSite: string; local: boolean };
  offline?: {
    issuer: string;
    resource: string | null;
    audience: string;
    scopes: string[];
    familyLifetimeDays: number;
  };
}

export interface OAuthConsentTransport {
  getConsent(input: { state: string }): Promise<OAuthConsentDetails>;
  submitConsentDecision(input: {
    decision: OAuthConsentDecision;
    state: string;
  }): Promise<{ redirectTo: string }>;
}

export interface OAuthAssistantConsentLabels {
  title: string;
  unverifiedName: string;
  destination: string;
  localDestination: string;
  renewal: string;
  warning: string;
  accessBoundary: string;
  accept: string;
  refuse: string;
  refused: string;
}

export interface OAuthConsentLabels {
  assistant?: OAuthAssistantConsentLabels;
  issuerLabel: string;
  resourceLabel: string;
  defaultAudienceLabel: string;
  offlineContinuation: string;
  technicalDetailsLabel: string;
  /** Template for a scope without a description; `{name}` is the scope name. */
  unknownScope: string;
  approve: string;
  approving: string;
  deny: string;
  denying: string;
  errorGeneric: string;
  loading: string;
  redirectUriLabel: string;
  scopeDescriptions: Record<string, string>;
  scopesTitle: string;
  title: string;
}

/** The description of a known scope; `offline_access` is described by the continuation text. */
export const findOAuthScopeDescription = (labels: OAuthConsentLabels, scope: string): string | undefined => {
  const descriptions: Record<string, string> = {
    offline_access: labels.offlineContinuation, ...labels.scopeDescriptions,
  };
  return (Object.hasOwn(descriptions, scope) && descriptions[scope]) || undefined;
};

/** The one line shown for a scope: its description, or its name when it has none. */
export const describeOAuthScope = (labels: OAuthConsentLabels, scope: string): string =>
  findOAuthScopeDescription(labels, scope) ?? labels.unknownScope.replace('{name}', () => scope);
