// T9, at the end of every phase: the complete log of its nginx against every address signed in that phase.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

const log = fs.readFileSync('/state/nginx.log', 'utf8'), lines = log.split('\n').filter(Boolean);
const signed = fs.existsSync('/state/signed.log') ? fs.readFileSync('/state/signed.log', 'utf8').trim().split('\n') : [];
const ACCESS = /^\d{4}-\S+ [A-Z]+ (\d{3}) \d+ [\d.]+ app_store=[\d ,:-]* first_byte=[\d. ,:-]* limit=(PASSED|REJECTED)?-?$/;
const NOTICE = /^\d{4}\/\d\d\/\d\d [\d:]+ (\[notice\] |\[error\] \d+#\d+: minio could not be resolved \(\d+: [\w ]+\)$)/; // the second: DNS, with the store's name only

test(`T9 ${lines.length} log lines hold no signed address, key or visitor's path (${signed.length} addresses)`, () => {
  assert.ok(signed.length > 0, 'addresses were signed');
  const secrets = new Set(signed.flatMap((address) => [address.slice(-64), address.split('?')[0]]));
  for (const text of [...secrets, 'X-Amz', 'benchbucket', '/file/', '/vector/', 'LEAK', 'account=']) assert.ok(!log.includes(text), text.slice(0, 40));
});

test('T9 every line is a request line, a notice of the process or a DNS failure', (t) => {
  const other = lines.filter((line) => !ACCESS.test(line) && !NOTICE.test(line));
  t.diagnostic(`requests ${lines.filter((line) => ACCESS.test(line)).length}, refused by a ceiling ${lines.filter((line) => line.endsWith('REJECTED')).length}`);
  t.diagnostic(lines.findLast((line) => / 503 /.test(line)) ?? 'no refusal');
  assert.ok(lines.some((line) => ACCESS.test(line)));
  assert.deepEqual(other, []);
});
