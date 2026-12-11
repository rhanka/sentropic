// Catalogue row label sanitization (SPEC_EVOL_REMOTE_FASTLANE.md §7.2):
// `name` and `workspaceLabel` are stripped of C0 and DEL characters and
// bounded to at most 64 UTF-8 bytes and at most 64 JCS-escaped content
// bytes — quote and backslash count as two JCS bytes each. When either
// limit is exceeded the label is replaced by the longest whole
// Unicode-scalar prefix that fits within both 61-byte limits plus the
// three-byte ellipsis U+2026, keeping the result deterministic and
// within both 64-byte bounds.
const encoder = new TextEncoder();

export const TRUNK_LABEL_MAX_UTF8_BYTES = 64;
export const TRUNK_LABEL_MAX_JCS_BYTES = 64;
export const TRUNK_LABEL_TRUNCATION_PREFIX_BYTES = 61;

const C0_OR_DEL = /[\u0000-\u001f\u007f]/gu;
const ELLIPSIS = '\u2026';

export function trunkLabelUtf8Bytes(label: string): number {
  return encoder.encode(label).length;
}

// Bytes the label occupies as string content inside a JCS encoding
// (JSON string escaping applied, surrounding quotes excluded).
export function trunkLabelJcsBytes(label: string): number {
  return encoder.encode(JSON.stringify(label).slice(1, -1)).length;
}

export function sanitizeTrunkLabel(label: string): string {
  const stripped = label.replace(C0_OR_DEL, '');
  if (
    trunkLabelUtf8Bytes(stripped) <= TRUNK_LABEL_MAX_UTF8_BYTES
    && trunkLabelJcsBytes(stripped) <= TRUNK_LABEL_MAX_JCS_BYTES
  ) {
    return stripped;
  }
  let utf8 = 0;
  let jcs = 0;
  let end = 0;
  for (const scalar of stripped) {
    const deltaUtf8 = encoder.encode(scalar).length;
    const deltaJcs = encoder.encode(JSON.stringify(scalar).slice(1, -1)).length;
    if (
      utf8 + deltaUtf8 > TRUNK_LABEL_TRUNCATION_PREFIX_BYTES
      || jcs + deltaJcs > TRUNK_LABEL_TRUNCATION_PREFIX_BYTES
    ) {
      break;
    }
    utf8 += deltaUtf8;
    jcs += deltaJcs;
    end += scalar.length;
  }
  return stripped.slice(0, end) + ELLIPSIS;
}
