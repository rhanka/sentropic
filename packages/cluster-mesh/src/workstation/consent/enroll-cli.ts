/**
 * Canonical `cluster enroll` CLI option parser and operator messages (Cut B A2/B3).
 */
export interface ClusterEnrollOptions {
  readonly profileUrl?: string;
  readonly expectedSha256Hex?: string;
  readonly preprodClusterId?: string;
  readonly help: boolean;
  readonly site?: string;
  readonly replace?: boolean;
}

export type ClusterEnrollParseResult =
  | { readonly ok: true; readonly options: ClusterEnrollOptions }
  | { readonly ok: false; readonly reason: string; readonly message: string };

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const CLUSTER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export const CLUSTER_ENROLL_USAGE =
  'Usage: cluster-mesh cluster enroll [--site <https-origin>] [--profile <https-url> --sha256 <64-hex>] [--replace]' as const;

export const CLUSTER_ENROLL_MESSAGES = {
  approvalPrompt: 'Open the approval URL in your browser and confirm view and control with a passkey.',
  noQrNotice: 'Copy the plain URL below (no QR code).',
  viewAndControlWarning: 'Approving grants view and control over consented sessions only.',
} as const;

export function parseClusterEnrollArgs(argv: readonly string[]): ClusterEnrollParseResult {
  let profileUrl: string | undefined;
  let expectedSha256Hex: string | undefined;
  let preprodClusterId: string | undefined;
  let help = false;
  let site: string | undefined;
  let replace = false;

  const takeValue = (i: number): string | null => {
    const val = argv[i + 1];
    return typeof val === 'string' && val.length > 0 && !val.startsWith('--') ? val : null;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--site') {
      if (site) return { ok: false, reason: 'repeated-option', message: '--site may be supplied only once.' };
      const value = takeValue(i);
      const url = value && URL.canParse(value) ? new URL(value) : null;
      if (!url || (value !== url.origin && value !== url.origin + '/') || url.protocol !== 'https:') {
        return { ok: false, reason: 'invalid-site', message: '--site requires an HTTPS origin.' };
      }
      site = url.origin;
      i += 1;
    } else if (arg === '--replace') {
      replace = true;
    } else if (arg === '--profile') {
      if (profileUrl) return { ok: false, reason: 'repeated-option', message: '--profile may be supplied only once.' };
      const val = takeValue(i);
      if (!val || !val.startsWith('https://')) {
        return { ok: false, reason: 'invalid-profile-url', message: '--profile requires an https:// URL.' };
      }
      profileUrl = val;
      i += 1;
    } else if (arg === '--sha256') {
      if (expectedSha256Hex) return { ok: false, reason: 'repeated-option', message: '--sha256 may be supplied only once.' };
      const val = takeValue(i);
      if (!val || !SHA256_HEX_RE.test(val)) {
        return { ok: false, reason: 'invalid-sha256', message: '--sha256 requires a 64-character hex digest.' };
      }
      expectedSha256Hex = val.toLowerCase();
      i += 1;
    } else if (arg === '--preprod') {
      if (preprodClusterId) return { ok: false, reason: 'repeated-option', message: '--preprod may be supplied only once.' };
      const val = takeValue(i);
      if (!val || !CLUSTER_ID_RE.test(val)) {
        return { ok: false, reason: 'invalid-preprod-id', message: '--preprod requires a valid cluster identifier.' };
      }
      preprodClusterId = val;
      i += 1;
    } else {
      return { ok: false, reason: 'unknown-option', message: 'An unknown option was supplied.' };
    }
  }

  if (!help && ((profileUrl && !expectedSha256Hex) || (!profileUrl && expectedSha256Hex))) {
    return {
      ok: false,
      reason: 'incomplete-profile-pin',
      message: '--profile and --sha256 must be supplied together.',
    };
  }
  return { ok: true, options: { profileUrl, expectedSha256Hex, preprodClusterId, help, ...(site && { site }), ...(replace && { replace }) } };
}

export function formatClusterEnrollCommand(opts: {
  readonly profileUrl: string;
  readonly sha256Hex: string;
  readonly preprodClusterId?: string;
}): string {
  const preprod = opts.preprodClusterId ? ` --preprod ${opts.preprodClusterId}` : '';
  return `cluster-mesh cluster enroll${preprod} --profile ${opts.profileUrl} --sha256 ${opts.sha256Hex.toLowerCase()}`;
}
