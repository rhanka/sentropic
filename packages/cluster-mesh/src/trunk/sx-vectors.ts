import type {
  SxAnswer, SxApproval, SxData, SxEvent, SxInput, SxPermission, SxQuestion, SxStatus, SxWatch,
} from './sx.js';

/**
 * Structured profile v2 vectors. Synthetic frames only, no live identifiers.
 * Hop sequences start at 1 in each direction because a ready link has already
 * consumed s=0. They are not live link sequencing.
 */
export function sxWireVectors() {
  const base = { v: 1, sid: 'session', ch: 2 } as const;
  const digest = 'a'.repeat(64);
  const watch: SxWatch = { ...base, t: 'x-sx-watch-v2', s: 1, producer: null, afterCliSeq: 0,
    receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131072 };
  const input: SxInput = { ...base, t: 'sx.input', s: 2, inputId: '7:8ac03eba-41d1-4541-92c7-68f1cd409b35',
    text: '  hé 🌐\n' };
  // Gemini ACP exec, native order: session, future sessions, once, reject. c1 and c2 share a native kind.
  const approval: SxApproval = { displayId: 'd1', requestId: 'r1', offerRevision: 'o1', expiresAt: 1800000000000,
    toolCallId: 't', toolName: 'shell', argsDigest: digest, detail: 'git status', target: 'workspace', choices: [
      { choiceId: 'c1', label: 'Allow for this session', effect: 'allow', lifetime: 'session', scope: 'git' },
      { choiceId: 'c2', label: 'Allow this command for all future sessions', effect: 'allow', lifetime: 'persistent',
        scope: 'git', destination: 'user policy' },
      { choiceId: 'c3', label: 'Allow once', effect: 'allow', lifetime: 'once' },
      { choiceId: 'c4', label: 'Reject', effect: 'deny', lifetime: 'once' },
    ] };
  // A form option labelled "Always" is an ordinary answer and grants nothing.
  const question: SxQuestion = { displayId: 'd2', requestId: 'r2', offerRevision: 'o2', expiresAt: 1800000000000,
    isBlocking: true, actions: ['submit', 'cancel'], fields: [
      { fieldId: 'f1', type: 'selection', prompt: 'Run the suite?', required: true, header: 'Suite',
        options: [{ optionId: 'o1', label: 'Unit' }, { optionId: 'o2', label: 'Always' }], maxSelected: 1 },
      { fieldId: 'f2', type: 'selection', prompt: 'Notes', required: false,
        options: [{ optionId: 'o1', label: 'None' }], allowOther: true },
    ] };
  const permission: SxPermission = { ...base, t: 'sx.permission', s: 3, requestId: 'r1', offerRevision: 'o1',
    choiceId: 'c1', argsDigest: digest };
  const answer: SxAnswer = { ...base, t: 'sx.answer', s: 4, requestId: 'r2', offerRevision: 'o2', action: 'submit',
    answers: [{ fieldId: 'f1', type: 'selection', optionIds: ['o2'] },
      { fieldId: 'f2', type: 'selection', optionIds: [], other: 'é 🌐' }] };
  const cancel: SxAnswer = { ...base, t: 'sx.answer', s: 5, requestId: 'r2', offerRevision: 'o2', action: 'cancel' };
  const appToNode = [watch, input, permission, answer, cancel];

  const source = { ...base, t: 'sx.event', producer: 'cli' } as const;
  const q = 'installed-qualified';
  let s = 0;
  const status = (data: SxStatus, turnId: string, sequence: number): SxEvent<'status'> =>
    ({ ...source, s: ++s, cliSeq: s, kind: 'status', payload: { turnId, sequence, data } });
  const turn = <K extends Exclude<keyof SxData, 'status'>>(kind: K, sequence: number,
    data: SxData[K]) => ({ ...source, s: ++s, cliSeq: s, kind, payload: { turnId: 'a', sequence, data } });
  const { requestId: _r, ...observed } = approval;
  const nodeToApp = [
    status({ status: 'capabilities', metadata: { revision: 1, readyForInput: true, liveBoundary: 0, ptyBytes: q,
      structuredDeltas: q, literalInput: q, completePermissionContext: q, permissionResponse: q,
      completeQuestionContext: q, questionResponse: q } }, 'view:1', 1),
    status({ status: 'user_message', metadata: { messageId: 'u', inputId: input.inputId, text: input.text } }, 'a', 1),
    turn('content_delta', 2, { delta: 'é' }),
    turn('content_delta', 3, { delta: '🌐' }),
    turn('tool_call_start', 4, { toolCallId: 't', name: 'read', argumentsText: '{}' }),
    status({ status: 'approval_required', metadata: approval }, 'a', 5),
    status({ status: 'delivery', metadata: { requestId: 'r1', disposition: 'applied', reason: 'confirmed',
      persistence: 'not_applicable' } }, 'view:2', 1),
    status({ status: 'approval_resolved', metadata: { displayId: 'd1', offerRevision: 'o1', outcome: 'answered',
      choiceId: 'c1' } }, 'a', 6),
    turn('tool_call_result', 7, { toolCallId: 't', output: 'ok', isError: false }),
    status({ status: 'question_required', metadata: question }, 'a', 8),
    status({ status: 'delivery', metadata: { requestId: 'r2', disposition: 'applied', reason: 'confirmed' } }, 'view:3', 1),
    status({ status: 'question_resolved', metadata: { displayId: 'd2', offerRevision: 'o2', outcome: 'submitted' } }, 'a', 9),
    status({ status: 'approval_required', metadata: { ...observed, displayId: 'd3', offerRevision: 'o3' } }, 'a', 10),
    status({ status: 'approval_required', metadata: { ...observed, displayId: 'd4', offerRevision: 'o4',
      reason: 'unsupported-scope', choices: [] } }, 'a', 11),
    status({ status: 'delivery', metadata: { requestId: 'r5', disposition: 'uncertain', reason: 'lost-receipt',
      persistence: 'uncertain', policyReceiptRef: 'p1' } }, 'view:4', 1),
    turn('done', 12, { finishReason: 'stop' }),
  ] satisfies SxEvent[];

  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
  const pad = (seed: string, limit: number, measure: (text: string) => number) =>
    seed + 'x'.repeat(limit - measure(seed));
  const escaped = 'é🌐"\\\n';
  const withText = (text: string): SxAnswer => ({ ...answer, answers: [{ fieldId: 'f1', type: 'text', text }] });
  const withDelta = (text: string) => ({ ...nodeToApp[2], payload: { ...nodeToApp[2].payload, data: { delta: text } } });
  const fullInput = { ...input, text: pad(escaped, 8192, text => bytes({ ...input, text })) };
  const answerFill = pad('', 8192, text => bytes(withText(text)));
  const fullAnswer = withText(answerFill);
  const deltaFill = pad(escaped, 24576, text => bytes(withDelta(text).payload));
  const delta = withDelta(deltaFill);
  const boundary = [fullInput, fullAnswer, delta];

  const choice = approval.choices[0];
  const required = (metadata: object) => ({ ...nodeToApp[5], payload: { ...nodeToApp[5].payload,
    data: { status: 'approval_required', metadata: { ...approval, ...metadata } } } });
  const invalid: unknown[] = [
    { ...watch, t: 'x-sx-watch' }, { ...watch, ch: 1 }, { ...watch, afterCliSeq: 1 }, { ...watch, extra: true },
    { ...fullInput, text: fullInput.text + 'x' }, { ...input, text: ' \n' },
    withText(answerFill + 'x'),
    withDelta(deltaFill + 'x'),
    { ...permission, decision: 'allow' }, { ...permission, scope: 'git' }, { ...permission, choiceId: '' },
    { ...permission, argsDigest: 'A'.repeat(64) }, { ...base, t: 'sx.permission', s: 3, requestId: 'r1',
      decision: 'allow', argsDigest: digest },
    { ...cancel, answers: [] }, { ...answer, answers: undefined }, { ...answer, action: 'accept' },
    { ...answer, answers: [answer.answers![0], answer.answers![0]] },
    { ...answer, answers: [{ fieldId: 'f1', type: 'selection', optionIds: ['o1', 'o1'] }] },
    { ...answer, answers: [{ fieldId: 'f1', type: 'secret', text: 'x' }] },
    required({ choices: [] }), required({ choices: [choice, choice] }), required({ reason: 'unsupported-scope' }),
    required({ choices: [{ ...choice, lifetime: 'persistent' }] }), required({ choices: [{ ...choice, scope: undefined }] }),
    required({ scope: 'session' }), required({ choices: [{ ...choice, effect: 'allow-always' }] }),
    { ...nodeToApp[6], payload: { ...nodeToApp[6].payload, data: { status: 'delivery', metadata: {
      requestId: 'r1', disposition: 'applied', reason: 'confirmed', persistence: 'saved' } } } },
    { ...nodeToApp[7], payload: { ...nodeToApp[7].payload, data: { status: 'approval_resolved', metadata: {
      displayId: 'd1', outcome: 'allow' } } } },
    { ...nodeToApp[9], payload: { ...nodeToApp[9].payload, data: { status: 'question_required', metadata: {
      ...question, fields: [{ ...question.fields[0], type: 'secret' }] } } } },
    { ...nodeToApp[0], cliSeq: 0 },
  ];

  // Schema-valid commands checked against the live offers. A new offer revision retires every old choice.
  const reoffered: SxApproval = { ...approval, offerRevision: 'o1b', choices: [approval.choices[0], approval.choices[2]] };
  const offers = { approval, question, reoffered };
  type Case = [keyof typeof offers, unknown];
  const membership: { offers: typeof offers; accepted: Case[]; rejected: Case[] } = { offers,
    accepted: [['approval', permission], ['question', answer], ['question', cancel],
      ['reoffered', { ...permission, offerRevision: 'o1b' }]],
    rejected: [
      ['reoffered', { ...permission, choiceId: 'c2', offerRevision: 'o1b' }], ['reoffered', permission],
      ['approval', { ...permission, choiceId: 'c9' }], ['approval', { ...permission, argsDigest: 'b'.repeat(64) }],
      ['approval', { ...permission, requestId: 'r9' }], ['approval', answer],
      ['question', { ...cancel, action: 'skip' }], ['question', { ...answer, answers: [answer.answers![1]] }],
      ['question', { ...answer, answers: [...answer.answers!].reverse() }],
      ['question', { ...answer, answers: [{ fieldId: 'f1', type: 'skip' }] }],
      ['question', { ...answer, answers: [{ fieldId: 'f1', type: 'selection', optionIds: ['o1', 'o2'] }] }],
      ['question', { ...answer, answers: [answer.answers![0], { fieldId: 'f9', type: 'skip' }] }],
      ['question', { ...answer, answers: [{ fieldId: 'f1', type: 'selection', optionIds: ['o1'], other: 'x' }] }],
    ],
  };
  return { appToNode, nodeToApp, boundary, invalid, membership };
}
