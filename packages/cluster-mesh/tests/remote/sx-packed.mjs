import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import {
  acceptsSxAnswer, acceptsSxPermission, createTrunkLinkSequencer, decodeTrunkFrame, encodeTrunkFrame, isSxRecord,
  isSxWatch, sxWireVectors, trunkRecordDirection, trunkRecordJcsBytes, validateTrunkRecord,
} from '@sentropic/cluster-mesh/trunk';

// Runs against the installed archive. Lengths count encoded JSON without the four-byte frame prefix.
const vectors = sxWireVectors();
const { appToNode, nodeToApp, boundary, invalid, membership } = vectors;
for (const [direction, stream] of [['app-to-node', appToNode], ['node-to-app', nodeToApp]]) {
  const seq = createTrunkLinkSequencer();
  assert(seq.observe(0)); // The ready link already consumed s=0.
  const lengths = [];
  for (const record of stream) {
    const bytes = trunkRecordJcsBytes(record);
    const frame = encodeTrunkFrame(record);
    const decoded = decodeTrunkFrame(frame);
    assert.deepEqual(decoded, record);
    assert.equal(trunkRecordDirection(decoded.t), direction);
    assert(seq.observe(decoded.s));
    assert(isSxRecord(decoded) || isSxWatch(decoded));
    assert.equal(new DataView(frame.buffer).getUint32(0), bytes.length);
    assert.deepEqual(encodeTrunkFrame(decoded), frame);
    lengths.push(bytes.length);
  }
  assert.deepEqual(lengths, direction === 'app-to-node'
    ? [177, 124, 190, 244, 108]
    : [528, 268, 162, 164, 203, 836, 273, 259, 199, 650, 244, 246, 822, 452, 299, 165]);
  console.log(direction, lengths);
}
for (const record of boundary) {
  assert(isSxRecord(record) && validateTrunkRecord(record).ok);
  assert.deepEqual(decodeTrunkFrame(encodeTrunkFrame(record)), record);
}
// The exported JSON drops undefined keys. Its negative vectors must stay negative.
const exported = JSON.parse(JSON.stringify(vectors));
for (const bad of [...invalid, ...exported.invalid]) assert(!isSxWatch(bad) && !isSxRecord(bad));
assert([...exported.appToNode, ...exported.nodeToApp, ...exported.boundary].every(r => isSxRecord(r) || isSxWatch(r)));
// Generic and strict checks agree on every command.
for (const bad of invalid.filter(r => ['sx.input', 'sx.permission', 'sx.answer'].includes(r.t))) {
  assert(!validateTrunkRecord(bad).ok);
}
const check = ([key, command]) => key === 'question'
  ? acceptsSxAnswer(command, membership.offers.question) : acceptsSxPermission(command, membership.offers[key]);
assert(membership.accepted.every(check) && exported.membership.accepted.every(check));
assert(!membership.rejected.some(check) && !exported.membership.rejected.some(check));
if (process.env.SX_FIXTURES_OUT) writeFileSync(process.env.SX_FIXTURES_OUT, JSON.stringify(vectors, null, 1) + '\n');
