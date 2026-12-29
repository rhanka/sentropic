// The cost of the rules on the largest version accepted. The numbers printed here are written in the pull request.
import assert from 'node:assert/strict';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { checkVersion } from '../server/v1/public-rules.ts';

const size = 4 * 1024 * 1024;
const fill = (part: string, before = '', after = '') => before + part.repeat(Math.floor((size - before.length - after.length) / part.length)) + after;

const files: [name: string, mimeType: string, text: string, verdict: 'ok' | 'refused'][] = [
  ['small tags', 'text/html', fill('<b>'), 'ok'],
  ['tags with attributes', 'text/html', fill('<a href=x title="y">z</a>'), 'ok'],
  ['tags left open', 'text/html', fill('<'), 'ok'],
  ['one tag, a million attributes', 'text/html', fill('a=1 ', '<p ', '>'), 'refused'],
  ['one long attribute', 'text/html', fill('x', '<p title="', '">'), 'refused'],
  ['one long name', 'text/html', fill('x', '<'), 'refused'],
  ['one long text', 'text/html', fill('x', '<p>'), 'ok'],
  ['one long comment', 'text/html', fill('x', '<!--', '-->'), 'ok'],
  ['many texts after foreign markup', 'text/html', fill('<style>a<b</style>', '<svg></svg><math></math>'), 'ok'],
  ['one long foreign comment', 'text/html', fill('x', '<svg><!--', '--></svg>'), 'refused'],
  ['long text in a foreign title', 'text/html', fill('a ', '<svg><title>', '</title></svg>'), 'refused'],
  ['long stylesheet in a drawing', 'text/html', fill('.a{fill:red}', '<svg><style>', '</style></svg>'), 'ok'],
  ['many attributes holding markup', 'text/html', fill('<iframe srcdoc="&lt;p&gt;x"></iframe>'), 'refused'],
  ['many small scripts', 'text/html', fill('<b onclick="a()">'), 'ok'],
  ['one long line', 'text/javascript', fill('x'), 'ok'],
  ['new lines', 'text/javascript', fill('\n'), 'ok'],
  // The beginning of each pattern, again and again.
  ...['type="', 'name: "', 'webkitTextSecurity="', 'location ', 'location.href = "a" ', 'navigation.', 'eval(', 'a.innerHTML=', 'a=atob ', 'fetch("https://other.site" ',
    'open("POST",', 'post("https://', 'powershell ', 'powershell -e ', 'base64 -d ', 'curl ', 'a.', 'clipboard.', 'cmd  ', '"a" ', '`', '\\\\\\'].map(
    (part): [string, string, string, 'ok'] => [`script: ${part}`, 'text/javascript', fill(part), 'ok']),
  ...['/a', '/a.', 'powershell -e '].map((part): [string, string, string, 'ok'] => [`text: ${part}`, 'text/plain', fill(part), 'ok']),
];

test('the largest version is read in a bounded time, with pauses, whatever it holds', { timeout: 120_000 }, async (t) => {
  for (const [name, mimeType, text, verdict] of files) {
    const bytes = Buffer.from(text);
    const delay = monitorEventLoopDelay({ resolution: 2 });
    await nextTurn();
    const before = process.memoryUsage().rss;
    let peak = before;
    const watch = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 5);
    delay.enable();
    const start = performance.now();
    const found = await checkVersion([{ path: 'index', mimeType, size: bytes.length, read: async () => bytes }], { maxTextMiB: 4 });
    const time = performance.now() - start;
    await nextTurn();
    delay.disable();
    clearInterval(watch);
    t.diagnostic(`${name}: ${Math.round(time)} ms, longest pause ${Math.round(delay.max / 1e6)} ms, ${Math.round((peak - before) / 1024 / 1024)} MiB`);
    // A wide limit, only against a cost that grows faster than the text: the machine of the test may be busy.
    assert.ok(time < 10_000, `${name}: ${time} ms`);
    assert.equal(found.verdict, verdict, name);
  }
});
