import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTextScan, OversizedTagError, readMarkup, readText } from '../server/v1/public-scan.ts';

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

async function read(html: string, xml = false) {
  const seen: string[] = [];
  await readMarkup(html, {
    tag: (name, attributes, line) => { seen.push(`${line}<${name}${[...attributes].map(([key, value]) => ` ${key}=${value.length > 20 ? value.length : value}`).join('')}>`); },
    text(inside, text, line) { if (text.trim()) seen.push(`${line}${inside ?? ''}:${text.length > 20 ? text.length : text}`); },
    close: (inside) => { seen.push(`/${inside}`); },
    again: (text, line) => { seen.push(`${line}again:${text}`); },
    unclear: (line) => { seen.push(`${line}unclear`); },
  }, { xml });
  return seen;
}

test('tags, scripts and styles are told apart, and a text shown on the page is no tag', async () => {
  assert.deepEqual(await read('<p Title="a &amp; b">&lt;input&gt;</p>\n<script>if(a<b)c</script>\n<style>p{}</style><textarea><input></textarea><!--<input>-->'),
    ['1<p title=a & b>', '1:<input>', '2<script>', '2script:if(a<b)c', '/script', '3<style>', '3style:p{}', '/style', '3<textarea>',
      '3textarea:<input>', '/textarea']);
});

test('foreign markup handling ends with the SVG drawing', async () => {
  assert.deepEqual(await read('<svg><title><input></title></svg><style><b></style><!--<i>-->'),
    ['1<svg>', '1<title>', '1<input>', '/title', '1<style>', '1style:<b>', '/style']);
  assert.deepEqual(await read('<svg><script/></svg>'), ['1<svg>', '1<script>', '1unclear']);
  assert.deepEqual(await read('<svg><script/><style><![CDATA[a>b]]></style></svg>', true),
    ['1<svg>', '1<script>', '1<style>', '1style:a>b', '/style']);
  assert.deepEqual(await read('<svg><style><![CDATA[a>b]]></style><foreignObject><textarea><b></textarea></foreignObject></svg>'),
    ['1<svg>', '1<style>', '1style:a>b', '/style', '1<foreignobject>', '1<textarea>', '1textarea:<b>', '/textarea']);
});

test('a value or a comment longer than a piece stays whole, and an oversized tag is refused', async () => {
  const long = 'é'.repeat(90_000);
  assert.deepEqual(await read(`<svg><!--${long}--></svg><img alt="${long}" id=x><b>`),
    ['1<svg>', `1again:${long}`, '1<img alt=90000 id=x>', '1<b>']);
  for (const html of [`<p ${'a '.repeat(1001)}>`, `<${'a'.repeat(200_000)}>`, `<p ${'a'.repeat(200_000)}>`, `<!DOCTYPE ${'a'.repeat(200_000)}>`]) {
    await assert.rejects(read(html), OversizedTagError);
  }
  assert.equal((await read(`<p ${Array.from({ length: 1000 }, (_, i) => 'a' + i).join(' ')}>`)).length, 1);
});
