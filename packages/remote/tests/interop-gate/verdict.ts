// The verdict of the interoperability gate. An expected failure is strict: it
// counts only while the case fails with the exact error on record. A case that
// starts to pass, fails differently, or never ran turns the gate red.

/** `error` is absent when the case passed. */
export interface CaseResult { readonly id: string; readonly error?: string }
export interface ExpectedFailures {
  readonly reasons: Readonly<Record<string, string>>;
  readonly cases: Readonly<Record<string, { readonly reason: string; readonly error: string }>>;
}
export interface Verdict { readonly green: boolean; readonly lines: readonly string[] }

export function judge(
  ids: readonly string[], results: readonly CaseResult[], expected: ExpectedFailures, strict: boolean,
): Verdict {
  const lines: string[] = [];
  const count = { passed: 0, expected: 0, red: 0 };
  const red = (line: string) => { count.red += 1; lines.push(line); };
  for (const id of ids) {
    const found = results.filter((result) => result.id === id);
    const known = expected.cases[id]?.error;
    if (found.length !== 1) {
      red(`FAIL ${id}: ran ${found.length} times instead of once`);
    } else if (found[0].error === undefined) {
      if (known === undefined || strict) { count.passed += 1; lines.push(`PASS ${id}`); }
      else red(`FAIL ${id}: passes now, remove its expected failure: ${known}`);
    } else if (strict || known === undefined) {
      red(`FAIL ${id}: ${found[0].error}`);
    } else if (found[0].error !== known) {
      red(`FAIL ${id}: ${found[0].error} (the expected failure on record is: ${known})`);
    } else {
      count.expected += 1;
      lines.push(`EXPECTED FAILURE ${id} [${expected.cases[id].reason}]: ${known}`);
    }
  }
  for (const id of new Set([...Object.keys(expected.cases), ...results.map((result) => result.id)])) {
    if (!ids.includes(id)) red(`FAIL ${id}: no such case`);
  }
  for (const [id, { reason }] of Object.entries(expected.cases)) {
    if (!expected.reasons[reason]) red(`FAIL ${id}: its expected failure names no known reason`);
  }
  if (count.expected > 0) lines.push(...Object.entries(expected.reasons).map(([name, text]) => `[${name}] ${text}`));
  lines.push(`${ids.length} cases: ${count.passed} passed, ${count.expected} expected failures, ${count.red} failed`);
  return { green: count.red === 0, lines };
}
