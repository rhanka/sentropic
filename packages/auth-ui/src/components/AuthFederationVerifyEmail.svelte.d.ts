import type { Component } from 'svelte';
import type { AuthUiError, AuthUiLabels, AuthUiTransport } from '../contracts.js';

export interface AuthFederationVerifyEmailProps {
  transport: AuthUiTransport;
  labels?: Partial<AuthUiLabels>;
  providerLabel: string;
  onCompleted: (location: string) => void | Promise<void>;
  onError?: (error: AuthUiError) => void;
}

declare const AuthFederationVerifyEmail: Component<AuthFederationVerifyEmailProps>;
export default AuthFederationVerifyEmail;
