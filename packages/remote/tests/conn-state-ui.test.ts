import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  hasRestrictiveLatch,
  isDecimalStateGeneration,
  isRecoveryOp,
  readConnStateHint,
  readControlLatches,
  readRecoverySuccessBody,
  recoveryExecutePath,
  resumes,
  serves,
  stoppedHere,
} from '../src/ui/catalogue/conn-state.ts';
import { t as say } from '../src/ui/i18n/text.ts';
import { readKillResult, readStopAnswer, stoppedAt } from '../src/ui/session-controls/kill.ts';

// r4 §2.4 step 0: the frame of the site, with its ordered latches and its required-but-nullable generation.
function connStateFrame(names: readonly string[], extra: Record<string, unknown> = {}) {
  return {
    t: 'conn.state', ch: 0, mode: 'restricted', control: names[0] ?? 'active', controlGrant: false,
    latches: [...names], brokerFencePending: false, persisted: false, stateGeneration: null,
    ...extra,
  };
}

test('should keep only the stop reason and epoch time, independently of a temporary control outage', () => {
  const frame = connStateFrame([], { reason: 'broker-generation-unconfirmed', brokerFencePending: true });
  assert.equal(Object.hasOwn(readConnStateHint(frame)!, 'lastStop'), false);
  for (const reason of ['owner-kill', 'recovery']) {
    const lastStop = { reason, at: 1_798_087_250_000 };
    assert.deepEqual(readConnStateHint({ ...frame, lastStop: { ...lastStop, other: 'ignore' } })?.lastStop, lastStop);
  }
  for (const lastStop of [null, { reason: 'unknown', at: 1 }, { reason: 'recovery', at: -1 },
    { reason: 'owner-kill', at: '1' }, { reason: 'recovery', at: 2.5 }]) {
    assert.equal(readConnStateHint({ ...frame, lastStop })?.lastStop, undefined);
  }
});

test('should read a stop from the latches or from their summary, whatever else the site names', () => {
  for (const [names, control, killed, quarantined] of [
    [['killed'], 'killed', true, false],
    // The site cuts at once, and writes it after: either of the two can say it first.
    [[], 'killed', true, false],
    [['killed'], 'active', true, false],
    [['quarantined', 'killed'], 'killed', true, true],
    // A name that this page does not know never hides a stop, nor makes one.
    [['held', 'killed'], 'held', true, false],
    [['held'], 'held', false, false],
    [[], 'active', false, false],
  ] as const) {
    const hint = readConnStateHint(connStateFrame(names, { control, reason: 'a-reason-of-tomorrow' }));
    assert.deepEqual(hint?.latches, { killed, quarantined }, `${names} ${control}`);
    assert.equal(hasRestrictiveLatch(hint!.latches), killed || quarantined);
  }
  // The latches are required, as a list of names: the pre-r4 object is no longer the wire.
  for (const latches of [undefined, 'killed', { killed: true, quarantined: false }, [1], [null]]) {
    assert.equal(readControlLatches(latches), null);
    assert.equal(readConnStateHint(connStateFrame([], { latches })), null);
  }
});

test('should read a stop from its number before the site has written it, and close everything for one that the site does not know', () => {
  const orderId = 'order-0123456789';
  const told = (names: readonly string[], extra: object) => {
    const { latches, persisted, orderId: named } = readConnStateHint(connStateFrame(names, extra))!;
    return { ...latches, persisted, named };
  };
  assert.deepEqual(told([], { orderId }), { killed: true, quarantined: false, persisted: false, named: orderId });
  assert.deepEqual(told(['killed'], { orderId, persisted: true }), { killed: true, quarantined: false, persisted: true, named: orderId });
  assert.deepEqual(told([], { orderId, persisted: true }), { killed: false, quarantined: false, persisted: true, named: orderId }, 'it is over');
  for (const other of ['short', 7, null]) assert.deepEqual(told([], { orderId: other }), { killed: false, quarantined: false, persisted: false, named: undefined });

  const open = readConnStateHint(connStateFrame(['quarantined'], { mode: 'full', persisted: true, stateGeneration: '7' }))!;
  for (const said of [open, undefined]) {
    const here = stoppedHere(said);
    assert.deepEqual([serves(here), resumes(here), here.persisted, here.latches], [false, false, false, { killed: true, quarantined: said !== undefined }]);
    assert.equal(here.stateGeneration, said ? '7' : null, 'the rest is what the site says');
  }
});

test('should tell a site that serves from one that holds for now, and from one that waits for a passkey', () => {
  const say = (names: readonly string[], mode: string) => {
    const hint = readConnStateHint(connStateFrame(names, { mode }))!;
    return serves(hint) ? 'serves' : resumes(hint) ? 'resumes' : 'closed';
  };
  assert.equal(say([], 'full'), 'serves');
  assert.equal(say([], 'restricted'), 'resumes');
  assert.equal(say(['held'], 'restricted'), 'resumes');
  assert.equal(say(['killed'], 'restricted'), 'closed');
  assert.equal(say(['quarantined'], 'restricted'), 'closed');
  assert.equal(say(['killed'], 'full'), 'closed');
});

test('should drop a frame that lacks what the page uses', () => {
  for (const field of ['mode', 'controlGrant', 'latches', 'brokerFencePending', 'persisted', 'stateGeneration']) {
    const frame: Record<string, unknown> = connStateFrame([]);
    delete frame[field];
    assert.equal(readConnStateHint(frame), null, field);
  }
  assert.equal(readConnStateHint(connStateFrame([], { brokerFencePending: 'yes' })), null);
  assert.equal(readConnStateHint(connStateFrame([], { grantExpiresAtMs: '1' })), null);
  assert.equal(readConnStateHint({ ...connStateFrame([]), t: 'hello' }), null);
});

test('should treat stateGeneration as a decimal string and never a JS number', () => {
  // Above Number.MAX_SAFE_INTEGER: a JS number would silently round, the string must not.
  const big = '9007199254740993';
  assert.equal(isDecimalStateGeneration(big), true);
  assert.equal(readConnStateHint(connStateFrame(['killed'], { stateGeneration: big }))?.stateGeneration, big);
  // A JSON number is rejected on the wire even when it is a safe integer.
  assert.equal(readConnStateHint(connStateFrame(['killed'], { stateGeneration: 9007199254740993 })), null);
  for (const value of ['0x10', '1e3', ' 12', '', 12, null]) assert.equal(isDecimalStateGeneration(value), false);
  // null is the available-but-unknown generation, not a decimal string — but a valid hint field.
  assert.equal(readConnStateHint(connStateFrame(['killed']))?.stateGeneration, null);
});

test('should read what a lift answered, and nothing from half an answer', () => {
  assert.deepEqual(readRecoverySuccessBody({ control: 'quarantined', latches: ['quarantined'], stateGeneration: '43' }),
    { latches: { killed: false, quarantined: true }, stateGeneration: '43' });
  for (const body of [null, 'ok', { latches: [], stateGeneration: '43' }, { control: 'active', stateGeneration: '43' },
    { control: 'active', latches: [], stateGeneration: 43 }, { control: 'active', latches: [] }]) {
    assert.equal(readRecoverySuccessBody(body), null);
  }
});

test('should read the kill result with fenced, persisted and workstationAcked as separate facts', () => {
  assert.deepEqual(readKillResult({
    fenced: true, persisted: false, workstationAcked: true, stateGeneration: '9007199254740993',
  }), { fenced: true, persisted: false, workstationAcked: true, stateGeneration: '9007199254740993' });
  assert.deepEqual(readKillResult({ fenced: true, persisted: true, workstationAcked: false }), {
    fenced: true, persisted: true, workstationAcked: false, stateGeneration: null,
  });
  // fenced must be literally true: nothing else is a local fence.
  assert.equal(readKillResult({ fenced: 'true', persisted: true, workstationAcked: true }), null);
  assert.equal(readKillResult({ persisted: true, workstationAcked: true }), null);
  // A numeric stateGeneration is not accepted: decimal string only.
  assert.equal(readKillResult({ fenced: true, persisted: true, workstationAcked: true, stateGeneration: 7 }), null);
});

test('should take a stop for done only on its whole confirmation, under its own number', () => {
  const orderId = 'order-0123456789';
  const done = { ok: true, fenced: true, persisted: true, enforced: true, stateGeneration: '9007199254740993', orderId };
  // Without a word of the workstation: a stop is one of the site alone.
  assert.equal(readStopAnswer(200, done, orderId), 'confirmed');
  for (const lacks of [{ ok: false }, { fenced: 'true' }, { persisted: false }, { enforced: undefined }, { stateGeneration: 7 },
    { stateGeneration: null }, { orderId: 'order-9876543210' }, { orderId: undefined }]) {
    assert.equal(readStopAnswer(200, { ...done, ...lacks }, orderId), undefined, JSON.stringify(lacks));
  }
  const refused = { ...done, ok: false };
  assert.equal(readStopAnswer(503, { ...refused, code: 'stop-pending' }, orderId), 'writing', 'written, and not applied yet');
  assert.equal(readStopAnswer(409, { ...refused, code: 'order-lifted' }, orderId), 'lifted');
  assert.equal(readStopAnswer(409, { ...refused, code: 'order-conflict' }, orderId), 'conflict');
  for (const [status, body] of [[409, refused], [409, { code: 'order-lifted' }], [503, refused], [500, { ...refused, code: 'order-lifted' }],
    [401, null], [200, 'ok'], [200, undefined]] as const) {
    assert.equal(readStopAnswer(status, body, orderId), undefined, `${status} settles nothing`);
  }
});

test('should say the hour of a stop alone for today, and its day before that', () => {
  const now = new Date(2026, 11, 25, 0, 5);
  const said = (lang: string, at?: Date) => {
    const doc = { documentElement: { lang } } as Document;
    const { key, values } = stoppedAt(doc, at?.getTime(), now);
    return say(doc, key, values);
  };
  const last = new Date(2026, 11, 23, 23, 59);
  assert.deepEqual([undefined, new Date(2026, 11, 25, 0, 1), new Date(2026, 11, 24, 23, 59), last].map((at) => said('fr', at)),
    ['Tu as tout arrêté', 'Tu as tout arrêté à 00:01', 'Tu as tout arrêté hier à 23:59', 'Tu as tout arrêté le 23 décembre à 23:59']);
  assert.match(said('en', last), /^You stopped everything on December 23 at 11:59\sPM$/);
});

test('should lift a stop and a quarantine on their own endpoints, and nothing else', () => {
  assert.equal(recoveryExecutePath('reactivate'), '/api/v1/reactivate');
  assert.equal(recoveryExecutePath('unquarantine'), '/api/v1/quarantine/recover');
  assert.deepEqual(['reactivate', 'unquarantine', 'resume-after-unclean', 'toString'].map(isRecoveryOp), [true, true, false, false]);
});
