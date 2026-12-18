// Engram three-graphs.json, ALPHA. Keep the exact bytes independent of the writer.
export const alpha = '{"assertions":[],"key":"engram:example-catalog/ALPHA/entry/","records":[{"key":"engram:example-catalog/ALPHA/record/seed","label":"Seed"}]}';
export const alphaDigest = '3ec5488ff44008629d45630d4c4b38f38dd6a31ac226b871158446c2192bf1a0';
export const safe = String.raw`{"__proto__":1,"text":"é🌱\u003c/script\u003e\u0026\u2028\u2029","z":[0,3]}`;
export const unsafe = [
  '{"a":1,"a":2}', '{"b":0,"a":1}', '{"text":"</script>"}', '["&"]', '["\u2028"]',
  '["\\u003C"]', '["\\ud800"]', '{"\\udfff":0}', '9007199254740992', '1.25', '-0', '1e0',
  '\ufeff{}', '{}\n', '[', '[1,]', '{"constructor":1,"constr\\u0075ctor":2}',
];
