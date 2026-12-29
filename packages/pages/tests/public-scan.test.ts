import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTextScan, readText } from '../server/v1/public-scan.ts';

test('a match is found once, with its line, wherever the text is cut', async () => {
  for (const before of [0, 1, 63_480, 65_530, 65_536, 67_580, 200_000]) {
    const found: [string, number][] = [];
    const scan = createTextScan([[/(?<!\w)needle\s=\s"x"/g, 'needle']], (finding, line) => found.push([finding, line()]));
    await readText('\n'.repeat(before) + 'needle = "x"\nmyneedle = "x"\n' + ' '.repeat(5000), scan);
    scan.end();
    assert.deepEqual(found, [['needle', before + 1]], String(before));
  }
});

test('two texts of a file never make one match, and each keeps its own line', () => {
  const found: number[] = [];
  const scan = createTextScan([[/a\s{0,9}b/g, 'ab']], (_finding, line) => found.push(line()));
  scan.add('a', 3);
  scan.separate();
  scan.add('b', 7);
  scan.separate();
  scan.add('\na b', 12);
  scan.end();
  assert.deepEqual(found, [13]);
});
