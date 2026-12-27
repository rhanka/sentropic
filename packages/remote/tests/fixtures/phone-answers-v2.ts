import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const file = readFileSync(new URL('./ANSWER-EXAMPLES-PHONE-V2.json', import.meta.url));
assert.equal(createHash('sha256').update(file).digest('hex'), 'cc45a980f8b43946c868d44c9f1cb6caa108e3bbfdc2a5b9f06e899db9fdaa5a');
export const phoneV2 = JSON.parse(String(file));
