import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readerAgentSrcTag, readerAgentUnsafe, type ReaderAgentDelivery } from '../server/reader-agent-payload.ts';
import { payloadFor, spliceAt, verifySplice, type SpliceEncoding } from '../server/focus-splice.ts';

// I1b off-path T2 (§4.3 payload verification space): splice now, verify served − unit ≡ stored.
// No wiring: the router and every serving path are untouched. A synthetic agent buffer keeps this
// increment independent of whichever pin CI installs (the pinned-bytes scan itself stays in I2).
const agent = { bytes: Buffer.from('synthetic-agent-bytes without delimiter text', 'utf8'), sha256: 'synthetic' };
const HEAD = '<html><head><title>t</title></head><body>x</body></html>';
const at = (stored: Buffer, needle: string) => stored.indexOf(Buffer.from(needle, 'ascii'));
const bom = (e: SpliceEncoding) => (e === 'utf-8' ? Buffer.from([0xef, 0xbb, 0xbf]) : e === 'utf-16le' ? Buffer.from([0xff, 0xfe]) : Buffer.from([0xfe, 0xff]));
const storedOf = (e: SpliceEncoding) => { const body = Buffer.from(HEAD, e === 'utf-8' ? 'utf8' : 'utf16le'); if (e === 'utf-16be') body.swap16(); return Buffer.concat([bom(e), body]); };

test('utf-8 byte space: SRC and INLINE splice round-trip, tampering is rejected', () => {
  const stored = storedOf('utf-8');
  const insertion = at(stored, '</head>');
  for (const delivery of ['src', 'inline'] as ReaderAgentDelivery[]) {
    const unit = payloadFor(agent, delivery, 'utf-8');
    assert.equal(unit, delivery === 'src' ? readerAgentSrcTag : `<script>${agent.bytes.toString('utf8')}</script>`);
    const served = spliceAt(stored, insertion, unit, 'utf-8');
    assert.equal(verifySplice(stored, served, unit, insertion, 'utf-8'), true, `${delivery} round-trip`);
    assert.deepEqual(served.subarray(0, 3), bom('utf-8'), 'BOM preserved');
    assert.equal(verifySplice(stored, stored, unit, insertion, 'utf-8'), false, 'unit absent from served fails');
    const tampered = Buffer.from(served);
    tampered[insertion + unit.length + 1] = tampered[insertion + unit.length + 1] ^ 0xff;
    assert.equal(verifySplice(stored, tampered, unit, insertion, 'utf-8'), false, 'tampered stored half fails');
  }
});

test('utf-8 byte space: INLINE wire slice is the agent buffer byte-for-byte', () => {
  const stored = storedOf('utf-8');
  const insertion = at(stored, '</head>');
  const unit = payloadFor(agent, 'inline', 'utf-8');
  assert.deepEqual(Buffer.from(unit.slice('<script>'.length, -'</script>'.length), 'utf8'), agent.bytes);
  assert.equal(verifySplice(stored, spliceAt(stored, insertion, unit, 'utf-8'), unit, insertion, 'utf-8'), true);
});

test('utf-16 character space: SRC round-trips, INLINE is refused, no ASCII byte equality is claimed', () => {
  for (const e of ['utf-16le', 'utf-16be'] as SpliceEncoding[]) {
    const stored = storedOf(e);
    const needle = Buffer.from('</head>', 'utf16le');
    if (e === 'utf-16be') needle.swap16();
    const insertion = stored.indexOf(needle);
    const unit = payloadFor(agent, 'src', e);
    const served = spliceAt(stored, insertion, unit, e);
    assert.equal(verifySplice(stored, served, unit, insertion, e), true, `${e} round-trip`);
    assert.equal(verifySplice(stored, stored, unit, insertion, e), false, `${e} unit absent fails`);
    assert.equal(served.includes(Buffer.from(unit, 'ascii')), false, `${e} served carries no ASCII-encoded tag`);
    assert.throws(() => payloadFor(agent, 'inline', e), /proven UTF-8/, `${e} INLINE refused`);
  }
});

test('planted scan gap: the unsafe scan rejects NUL, clean synthetic bytes pass', () => {
  assert.equal(readerAgentUnsafe(agent.bytes), false);
  const planted = Buffer.concat([agent.bytes.subarray(0, 8), Buffer.from([0]), agent.bytes.subarray(8)]);
  assert.equal(readerAgentUnsafe(planted), true, 'planted NUL must be caught');
});
