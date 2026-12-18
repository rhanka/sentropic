import assert from 'node:assert/strict';
import {
  createTrunkLinkSequencer, decodeTrunkFrame, encodeTrunkFrame, isSxRecord, isSxWatch,
  sxWireVectors, trunkRecordDirection, trunkRecordJcsBytes, validateTrunkRecord,
} from '@sentropic/cluster-mesh/trunk';

const { appToNode, nodeToApp, invalid } = sxWireVectors();
for (const [direction, stream] of [['app-to-node', appToNode], ['node-to-app', nodeToApp]]) {
  const seq = createTrunkLinkSequencer();
  const lengths = [];
  for (const record of stream) {
    const bytes = trunkRecordJcsBytes(record);
    const frame = encodeTrunkFrame(record);
    const decoded = decodeTrunkFrame(frame);
    assert.deepEqual(decoded, record);
    assert.equal(trunkRecordDirection(decoded.t), direction);
    assert(seq.observe(decoded.s));
    assert(isSxRecord(decoded) || isSxWatch(decoded));
    assert.equal(frame.byteLength, 4 + bytes.length);
    assert.equal(new DataView(frame.buffer).getUint32(0), bytes.length);
    assert.deepEqual(encodeTrunkFrame(decoded), frame);
    lengths.push(bytes.length);
  }
  assert.deepEqual(lengths, direction === 'app-to-node'
    ? [174, 91, 177, 179, 171]
    : [439, 235, 162, 164, 203, 199, 162]);
  console.log(direction, lengths);
}
for (const bad of invalid) assert(!isSxWatch(bad) && !isSxRecord(bad));
const terminal = { v: 1, t: 'term.out', ch: 2, s: 7, sid: 'session', incarnation: 1,
  firstSeq: 1, lastSeq: 1, seg: 0, segLast: true, dataB64: 'aGk=' };
assert(validateTrunkRecord(terminal).ok);
assert.deepEqual(decodeTrunkFrame(encodeTrunkFrame(terminal)), terminal);
