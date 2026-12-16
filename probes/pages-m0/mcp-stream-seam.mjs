// M0 probe A: MCP streaming dispatch seam (design section 4.6).
// Replicates the Pages contract proven by code reading:
//   router.ts passes a lazy read() closure; artifact-routes.ts verifies the
//   actor BEFORE read() is ever called (mcp-auth verify, then mcp()).
// This probe shows the same shape streams a large tools/call body with
// bounded retention: auth failure consumes zero body bytes; on success the
// base64 content field is decoded incrementally into a running SHA-256.
// The field scanner is deliberately targeted (probe only); M4 uses the
// stream-json tokenizer for general documents. Oracle: SHA-256 of the
// generated plaintext computed independently in this harness.
import { createHash, randomBytes } from 'node:crypto';

const SIZE = 20 * 1024 * 1024; // plaintext payload (probe scale, not the 65 MiB cap)
const plain = randomBytes(SIZE);
const oracle = createHash('sha256').update(plain).digest('hex');
const b64 = plain.toString('base64');
const head = '{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"artifacts_publish","arguments":{"files":[{"path":"index.html","content":"';
const tail = '"}]}}}';
const total = head.length + b64.length + tail.length;

function* bodyChunks() {
  yield Buffer.from(head, 'utf8');
  for (let i = 0; i < b64.length; i += 65536) yield Buffer.from(b64.slice(i, i + 65536), 'utf8');
  yield Buffer.from(tail, 'utf8');
}

function verify(headers) {
  if (!headers.authorization) throw new Error('missing bearer');
  return { sub: 'probe', scopes: ['pages:artifacts:write'] };
}

// Incremental base64 decoder: retains only the incomplete final quantum.
function createIncrementalBase64() {
  const hash = createHash('sha256');
  let carry = '', bytes = 0, maxCarry = 0;
  return {
    feed(s) {
      const all = carry + s;
      const cut = all.length - (all.length % 4);
      if (cut > 0) { const b = Buffer.from(all.slice(0, cut), 'base64'); hash.update(b); bytes += b.length; }
      carry = all.slice(cut);
      if (carry.length > maxCarry) maxCarry = carry.length;
    },
    finish() { if (carry) { const b = Buffer.from(carry, 'base64'); hash.update(b); bytes += b.length; carry = ''; } return { digest: hash.digest('hex'), bytes, maxCarry }; },
  };
}

// Targeted scanner: locate `"content":"`, then feed slice contents until the
// closing quote. Base64 alphabet contains no quote or backslash, so a plain
// quote search is exact for this field; escapes would end capture instead.
function scan(chunks) {
  const marker = '"content":"';
  let state = 0; // 0 seek marker, 1 in value, 2 done
  let matched = 0, esc = false;
  const dec = createIncrementalBase64();
  for (const chunk of chunks) {
    const text = chunk.toString('utf8');
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (state === 0) {
        matched = ch === marker[matched] ? matched + 1 : (ch === '"' ? 1 : 0);
        if (matched === marker.length) { state = 1; matched = 0; }
      } else if (state === 1) {
        if (esc) { esc = false; continue; }
        if (ch === '\\') { esc = true; continue; }
        if (ch === '"') { state = 2; break; }
        dec.feed(ch);
      }
    }
    if (state === 2) break;
  }
  if (state !== 2) throw new Error('content field not terminated');
  return dec.finish();
}

let pulled = 0;
function* counted() { for (const c of bodyChunks()) { pulled++; yield c; } }
let authRejected = false;
try { verify({}); scan(counted()); } catch { authRejected = true; }
console.log(`auth-rejected=${authRejected} body-chunks-pulled-on-reject=${pulled}`);

const rss0 = process.memoryUsage().rss;
const t0 = Date.now();
const out = scan(bodyChunks());
const ms = Date.now() - t0;
console.log(`total-body-bytes=${total} plaintext-bytes=${SIZE}`);
console.log(`decoded-bytes=${out.bytes} digest-match=${out.digest === oracle}`);
console.log(`max-base64-carry-chars=${out.maxCarry} elapsed-ms=${ms} rss-delta-mib=${((process.memoryUsage().rss - rss0) / 1048576).toFixed(2)}`);
if (!authRejected || pulled !== 0) throw new Error('seam ordering violated');
if (out.digest !== oracle || out.bytes !== SIZE) throw new Error('streaming digest mismatch');
console.log('PROBE-A PASS');
