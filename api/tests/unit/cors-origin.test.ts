import { describe, it, expect } from 'vitest';
import { isOriginAllowed, parseAllowedOrigins } from '../../src/utils/cors';

// Exact-origin credentialed CORS (security fix 30/11): host wildcards must
// NOT grant credentialed CORS unless an explicit opt-in is set (prod never
// sets it). Non-http(s) scheme wildcards are refused the same way.
describe('isOriginAllowed exact-origin default', () => {
  it('matches exact origins', () => {
    expect(isOriginAllowed('https://sentropic.sent-tech.ca', ['https://sentropic.sent-tech.ca'])).toBe(true);
    expect(isOriginAllowed('https://auth.sent-tech.ca', [
      'https://sentropic.sent-tech.ca',
      'https://auth.sent-tech.ca',
    ])).toBe(true);
  });

  it('refuses https host wildcards by default', () => {
    expect(isOriginAllowed('https://evil.pages.sent-tech.ca', ['https://*.sent-tech.ca'])).toBe(false);
    expect(isOriginAllowed('https://x.pages.immo.sent-tech.ca', ['https://*.sent-tech.ca'])).toBe(false);
    expect(isOriginAllowed('https://app.sent-tech.ca', ['https://*.sent-tech.ca'])).toBe(false);
  });

  it('refuses non-https scheme wildcards by default', () => {
    expect(isOriginAllowed('chrome-extension://abcdef', ['chrome-extension://*'])).toBe(false);
    expect(isOriginAllowed('vscode-webview://uuid-1234', ['vscode-webview://*'])).toBe(false);
  });

  it('honours host wildcards only with the explicit opt-in', () => {
    expect(
      isOriginAllowed('https://app.sent-tech.ca', ['https://*.sent-tech.ca'], { allowWildcardHosts: true }),
    ).toBe(true);
    expect(
      isOriginAllowed('https://evil.pages.sent-tech.ca', ['https://*.sent-tech.ca'], { allowWildcardHosts: true }),
    ).toBe(true);
    expect(
      isOriginAllowed('https://malicious-sent-tech.ca', ['https://*.sent-tech.ca'], { allowWildcardHosts: true }),
    ).toBe(false);
  });

  it('rejects lookalike domains in every mode', () => {
    for (const options of [undefined, { allowWildcardHosts: true }]) {
      expect(isOriginAllowed('https://malicious-sent-tech.ca', ['https://*.sent-tech.ca'], options)).toBe(false);
      expect(isOriginAllowed('https://sent-tech.ca.evil.com', ['https://sent-tech.ca'], options)).toBe(false);
    }
  });
});

describe('parseAllowedOrigins', () => {
  it('splits and trims entries', () => {
    expect(parseAllowedOrigins('https://a.example, https://b.example ')).toEqual([
      'https://a.example',
      'https://b.example',
    ]);
  });
});

