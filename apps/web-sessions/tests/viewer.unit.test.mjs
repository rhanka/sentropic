import assert from 'node:assert/strict';
import { test } from 'node:test';
import { onPage } from './page-fixture.mjs';

test('viewer-is-closed: keeps readable HTML in a sandbox without executable or network markup', async () => {
  const result = await onPage('<main></main>', ['viewer/frame', 'viewer/viewer'], () => {
    const html = '<h1>Report</h1><table style="background:url(https://fixture.invalid/asset)"><tr><td>Cell</td></tr></table>' +
      '<a href="https://fixture.invalid/elsewhere" onclick="alert(1)">Reference</a>' +
      '<script>alert("hidden")</script><img src="https://fixture.invalid/pixel" alt="Chart">' +
      '<iframe srcdoc="<script>alert(1)</script>"></iframe><form action="https://fixture.invalid/post"><input></form>' +
      '<meta http-equiv="refresh" content="0;url=https://fixture.invalid/next">';
    const markdown = 'An answer\n\n````html\n' + html + '\n````';
    const frame = fixture.pageFrame(document, 'Preview');
    fixture.renderPage(frame, fixture.pageInAnswer(markdown));
    return { srcdoc: frame.srcdoc, sandbox: frame.getAttribute('sandbox'),
      unfinished: fixture.pageInAnswer('```html\n<h1>Partial</h1>') ?? null };
  });
  assert.equal(result.sandbox, '');
  assert.equal(result.unfinished, null);
  assert.match(result.srcdoc, /default-src 'none'/);
  assert.match(result.srcdoc, /<h1>Report<\/h1>.*<td>Cell<\/td>.*Reference.*Chart/s);
  assert.doesNotMatch(result.srcdoc, /fixture\.invalid|<script|<iframe|<form|onclick|http-equiv="refresh"|style=/);
});
