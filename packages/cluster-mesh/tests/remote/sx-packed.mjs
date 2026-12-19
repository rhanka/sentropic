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
for (const bad of invalid) {
  assert(!isSxWatch(bad) && !isSxRecord(bad));
  if (bad.t === 'sx.permission') assert(!validateTrunkRecord(bad).ok);
}
const terminal = { v: 1, t: 'term.out', ch: 2, s: 7, sid: 'session', incarnation: 1,
  firstSeq: 1, lastSeq: 1, seg: 0, segLast: true, dataB64: 'aGk=' };
assert(validateTrunkRecord(terminal).ok);
assert.deepEqual(decodeTrunkFrame(encodeTrunkFrame(terminal)), terminal);

// Use each independent command as the answer to a different pending callback.
// The display resolution and native delivery receipt have distinct identities.
for (const command of appToNode.filter(record => record.t === 'sx.permission')) {
  const { requestId, decision, argsDigest } = command;
  const displayId = 'display-' + requestId;
  const pending = { displayId, requestId, argsDigest, toolCallId: 'call-' + requestId,
    toolName: 'read', detail: 'read sample', target: 'sample', scope: 'session', expiresAt: 1800000000000 };
  const status = (status, metadata, turnId, sequence, s) => ({
    ...nodeToApp[0], s, cliSeq: s + 1, payload: { turnId, sequence, data: { status, metadata } },
  });
  const turnId = 'answer-' + requestId;
  const delivery = { requestId, disposition: 'applied', reason: 'confirmed' };
  for (const record of [
    status('approval_required', pending, turnId, 1, 7),
    status('delivery', delivery, 'view:' + requestId, 1, 8),
    status('approval_resolved', { displayId, outcome: decision }, turnId, 2, 9),
    status('gap', { reason: 'evicted', liveBoundary: 10 }, 'view:gap', 1, 10),
  ]) {
    const decoded = decodeTrunkFrame(encodeTrunkFrame(record));
    assert(isSxRecord(decoded));
    assert.deepEqual(decoded, record);
  }
  assert(!isSxRecord(status('delivery', { ...delivery, inputId: 'input' }, 'view:d', 1, 8)));
  assert(!isSxRecord(status('delivery', delivery, 'view:d', 2, 8)));
  assert(!isSxRecord(status('approval_required', { ...pending, controller: true }, turnId, 1, 7)));
}
