// CM-VAULT V0 platform qualification probes (r4 section 3): verify
// effective protections rather than configuration declarations. Facts are
// read from the running kernel and the actual crypto runtime; missing
// evidence refuses, and an unqualified host stays unqualified.
import * as nodeCrypto from 'node:crypto';
import { readFileSync } from 'node:fs';

/** Effective process-protection facts. `undefined` means the fact could not
 * be evidenced on this platform. */
export interface ProcessProtectionFacts {
  readonly platform: string;
  readonly ptraceScope: number | undefined;
  readonly coreDumpLimitBytes: number | undefined;
  readonly swapTotalBytes: number | undefined;
  readonly noNewPrivs: boolean | undefined;
}

const readProcFile = (path: string): string | undefined => {
  try { return readFileSync(path, 'utf8'); } catch { return undefined; }
};
const parseInteger = (value: string | undefined): number | undefined => {
  if (value === undefined) return undefined;
  const parsed = Number.parseInt(value.trim(), 10);
  return Number.isInteger(parsed) ? parsed : undefined;
};

/** Probe the current process: Yama ptrace scope, soft core-dump limit,
 * configured swap and the no-new-privileges flag. */
export function probeProcessProtections(): ProcessProtectionFacts {
  const limits = readProcFile('/proc/self/limits');
  const coreLine = limits?.split('\n').find((line) => line.startsWith('Max core file size'));
  const meminfo = readProcFile('/proc/meminfo');
  const swapLine = meminfo?.split('\n').find((line) => line.startsWith('SwapTotal:'));
  const status = readProcFile('/proc/self/status');
  const noNewPrivsLine = status?.split('\n').find((line) => line.startsWith('NoNewPrivs:'));
  const swapKb = parseInteger(swapLine?.replace('SwapTotal:', ''));
  return {
    platform: process.platform,
    ptraceScope: parseInteger(readProcFile('/proc/sys/kernel/yama/ptrace_scope')),
    coreDumpLimitBytes: parseInteger(coreLine?.trim().split(/\s+/)[4]),
    swapTotalBytes: swapKb === undefined ? undefined : swapKb * 1024,
    noNewPrivs: noNewPrivsLine === undefined ? undefined : noNewPrivsLine.includes('1'),
  };
}

export type ProcessProtectionVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: 'PROCESS_PROTECTIONS_NOT_EFFECTIVE'; readonly reasons: readonly string[] };

/** A qualified Linux host needs restricted ptrace, no core dumps, swap
 * disabled (V1 takes no `mlock` dependency) and no-new-privileges set. */
export function evaluateProcessProtections(facts: ProcessProtectionFacts): ProcessProtectionVerdict {
  const reasons: string[] = [];
  if (facts.platform !== 'linux') reasons.push('only Linux is a qualified V1 platform');
  if (!(typeof facts.ptraceScope === 'number' && facts.ptraceScope >= 1)) reasons.push('ptrace is not effectively restricted');
  if (facts.coreDumpLimitBytes !== 0) reasons.push('core dumps are not effectively disabled');
  if (facts.swapTotalBytes !== 0) reasons.push('swap is not disabled on this host');
  if (facts.noNewPrivs !== true) reasons.push('no-new-privileges is not in effect');
  return reasons.length > 0
    ? { ok: false, code: 'PROCESS_PROTECTIONS_NOT_EFFECTIVE', reasons }
    : { ok: true };
}

/** Crypto capability facts detected from the actual runtime. HPKE (RFC 9180)
 * has no Node.js built-in in the qualified runtime; a pinned, independently
 * qualified implementation is required before envelopes can claim it. */
export interface CryptoCapabilityFacts {
  readonly hpkeAvailable: boolean;
  readonly hkdfSha256: boolean;
  readonly scrypt: boolean;
  readonly webCryptoSubtle: boolean;
}

export function probeCryptoCapabilities(): CryptoCapabilityFacts {
  const cryptoRecord = nodeCrypto as unknown as Record<string, unknown>;
  return {
    hpkeAvailable: Object.keys(cryptoRecord).some((key) => /hpke/i.test(key)),
    hkdfSha256: typeof cryptoRecord.hkdfSync === 'function',
    scrypt: typeof cryptoRecord.scryptSync === 'function',
    webCryptoSubtle: globalThis.crypto?.subtle != null,
  };
}

export type HpkeVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: 'HPKE_NOT_QUALIFIED'; readonly reasons: readonly string[] };

export function evaluateHpkeQualification(facts: CryptoCapabilityFacts): HpkeVerdict {
  const reasons: string[] = [];
  if (!facts.hpkeAvailable) reasons.push('no RFC 9180 HPKE implementation is available in the qualified runtime');
  if (!facts.hkdfSha256) reasons.push('HKDF-SHA256 is unavailable');
  if (!facts.scrypt) reasons.push('scrypt is unavailable');
  return reasons.length > 0
    ? { ok: false, code: 'HPKE_NOT_QUALIFIED', reasons }
    : { ok: true };
}
