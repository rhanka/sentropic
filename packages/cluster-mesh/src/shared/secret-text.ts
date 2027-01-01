// Deterministic secret-content detectors (SPEC_LIVE §10, L4b-2).
// A text may hold several MiB: each rule reads it once. `x{20}x*` is `x{20,}`, written so that a long run costs less memory.
const JWT_BEARER_RULE = 'secret:jwt-bearer';
const SECRET_TEXT_RULES: readonly { readonly rule: string; readonly regex: RegExp }[] = [
  { rule: 'secret:private-key-pem', regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { rule: 'secret:aws-access-key', regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { rule: 'secret:github-token', regex: /\b(?:gh[pousr]_[A-Za-z0-9_]{20}[A-Za-z0-9_]*|github_pat_[A-Za-z0-9_]{20}[A-Za-z0-9_]*)\b/ },
  { rule: 'secret:api-sk-token', regex: /\bsk-(?:live-|test-|proj-|ant-)?[A-Za-z0-9_-]{20}[A-Za-z0-9_-]*\b/ },
  { rule: 'secret:slack-token', regex: /\bxox[baprs]-[A-Za-z0-9-]{10}[A-Za-z0-9-]*\b/ },
  { rule: 'secret:stripe-token', regex: /\b[sr]k_(?:live|test)_[\w-]{8}[\w-]*/ },
  { rule: 'secret:vendor-token', regex: /\b(?:glpat-|npm_|pypi-|dckr_pat_|hf_|gsk_|xai-)[\w-]{8}[\w-]*/ },
  { rule: 'secret:sendgrid-token', regex: /\bSG\.[\w-]{8}[\w-]*\.[\w-]{8}[\w-]*/ },
  { rule: 'secret:twilio-key', regex: /\bSK[a-zA-Z0-9]{32}\b/ },
  { rule: 'secret:webhook', regex: /https?:\/\/(?:hooks\.slack\.com\/services|(?:\w+\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks)\/[^\s"'<>]+/i },
  { rule: JWT_BEARER_RULE, regex: /(?<![\w-])(?=([\w-]*?)\beyJ)\1eyJ[\w-]{10}[\w-]*\.eyJ[\w-]{10}[\w-]*\.[\w-]{10}[\w-]*\b/ },
  {
    rule: 'secret:credential-assignment',
    regex: /\b(?:api_secret|secret_key|private_key|auth_token|access_token|client_secret|db_password|database_password)\s*[:=]\s*['"]?[A-Za-z0-9/+_.-]{12}[A-Za-z0-9/+_.-]*/i,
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
export const maskSecretText = (text: string): MaskedSecretText => maskPassages(text, [], false);
export const collectSecretSpans = (text: string, spans: [number, number][], assigned: boolean): boolean => {
  let privateKey = false;
  for (const { rule, regex } of SECRET_TEXT_RULES) {
    if (assigned && rule === 'secret:credential-assignment') continue;
    for (const match of text.matchAll(new RegExp(regex.source, `${regex.flags}g`))) {
      const start = match.index ?? 0;
      const prefixLength = rule === JWT_BEARER_RULE ? (match[1]?.length ?? 0) : 0;
      spans.push([start + prefixLength, start + match[0].length]);
      if (rule === 'secret:private-key-pem') privateKey = true;
    }
  }
  return privateKey;
};
export const maskPassages = (text: string, spans: [number, number][], assigned = true): MaskedSecretText => {
  const privateKey = collectSecretSpans(text, spans, assigned);
  if (spans.length === 0) return { text, masked: 0, privateKey: false };
  let [out, end, masked] = ['', 0, 0];
  for (const [from, to] of spans.sort((a, b) => a[0] - b[0])) {
    if (masked === 0 || from >= end) {
      out += text.slice(end, from) + SECRET_MASK;
      masked += 1;
    }
    end = Math.max(end, to);
  }
  const rest = maskPassages(out + text.slice(end), [], assigned); // what is left must match no rule
  return { text: rest.text, masked: masked + rest.masked, privateKey };
};
