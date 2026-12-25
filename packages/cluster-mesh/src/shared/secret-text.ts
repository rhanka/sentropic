// Deterministic secret-content detectors (SPEC_LIVE §10, L4b-2).
const SECRET_TEXT_RULES: readonly { readonly rule: string; readonly regex: RegExp }[] = [
  { rule: 'secret:private-key-pem', regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { rule: 'secret:aws-access-key', regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { rule: 'secret:github-token', regex: /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { rule: 'secret:api-sk-token', regex: /\bsk-(?:live-|test-|proj-|ant-)?[A-Za-z0-9_-]{20,}\b/ },
  { rule: 'secret:slack-token', regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { rule: 'secret:jwt-bearer', regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  {
    rule: 'secret:credential-assignment',
    regex: /\b(?:api_secret|secret_key|private_key|auth_token|access_token|client_secret|db_password|database_password)\s*[:=]\s*['"]?[A-Za-z0-9/+_.-]{12,}/i,
  },
];

export const matchSecretRule = (text: string): string | null => {
  if (typeof text !== 'string' || text.length === 0) return null;
  for (const entry of SECRET_TEXT_RULES) {
    if (entry.regex.test(text)) return entry.rule;
  }
  return null;
};

export const containsSecretText = (text: string): boolean => matchSecretRule(text) !== null;

/** What replaces a masked passage. No secret rule matches it. */
export const SECRET_MASK = '[masked]';

export interface MaskedSecretText {
  readonly text: string;
  readonly masked: number;
  /** The text held a private key: its body cannot be masked by a rule on its header. */
  readonly privateKey: boolean;
}

/** Replace every match of every secret rule. Overlapping matches become one passage, so no part of a value stays. */
export const maskSecretText = (text: string): MaskedSecretText => {
  const spans: [number, number][] = [];
  let privateKey = false;
  for (const { rule, regex } of SECRET_TEXT_RULES) {
    for (const match of text.matchAll(new RegExp(regex.source, `${regex.flags}g`))) {
      const from = match.index ?? 0;
      spans.push([from, from + match[0].length]);
      if (rule === 'secret:private-key-pem') privateKey = true;
    }
  }
  if (spans.length === 0) return { text, masked: 0, privateKey: false };
  let [out, end, masked] = ['', 0, 0];
  for (const [from, to] of spans.sort((a, b) => a[0] - b[0])) {
    if (masked === 0 || from >= end) {
      out += text.slice(end, from) + SECRET_MASK;
      masked += 1;
    }
    end = Math.max(end, to);
  }
  const rest = maskSecretText(out + text.slice(end)); // what is left must match no rule
  return { text: rest.text, masked: masked + rest.masked, privateKey };
};
