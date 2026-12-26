import { expect, it } from 'vitest';
import { livePrefix } from '../../../src/workstation/conversation/live-text.js';
import { screened } from '../../../src/workstation/conversation/masking.js';
import { cuts } from './masking-lab.js';

const url = 'https://api.invalid';
const commands = [
  ['curl --password=violet ' + url, 'curl --password=[masked] ' + url],
  ['curl --password=[masked] ' + url, 'curl --password=[masked] ' + url],
  ['--password=\\\n  violet ' + url, '--password=[masked] ' + url],
  ['--password=vio\\\r\nlet\\ meadow --token orchid url', '--password=[masked] --token [masked] url'],
  ['--password="violet meadow"tail url', '--password=[masked] url'],
  ['--password=violet \\\n  -H "Authorization: Bearer orchid" \\\n  ' + url,
    '--password=[masked] \\\n  -H "Authorization: Bearer [masked]" \\\n  ' + url],
  ['curl -H "Authorization: Bearer X" \\\n  -s \\\n  ' + url,
    'curl -H "Authorization: Bearer [masked]" \\\n  -s \\\n  ' + url],
  ["curl --header 'Authorization: Bearer \\\n  violet meadow' \\\n  " + url,
    "curl --header 'Authorization: Bearer [masked]' \\\n  " + url],
  ['curl -H "Authorization: Bearer violet\\" meadow" ' + url, 'curl -H "Authorization: Bearer [masked]" ' + url],
  ['curl -H "Authorization: Bearer violet\nmeadow', 'curl -H "Authorization: Bearer [masked]'],
  ['curl --password=violet --password=orchid url', 'curl --password=[masked] --password=[masked] url'],
  ['--password=\\"violet meadow\\" url', '--password=[masked]'],
  ['--password=violet\u00a0meadow url', '--password=[masked]'],
  ['--password=$(get key) url', '--password=[masked]'],
  ['--password={ "key": "violet" } url', '--password=[masked]'],
  ['curl -H "Authorization: Bearer $TOKEN" \\\n  url', 'curl -H "Authorization: Bearer [masked]" \\\n  url'],
  ['db_password = os.environ["DB_PASSWORD"]', 'db_password = [masked]'],
  ['password: violet meadow', 'password: [masked]'],
  ['Authorization: Bearer violet meadow', 'Authorization: Bearer [masked]'],
];

const wraps = [
  ['https://user:violet\nmeadow@host', 'https://user:[masked]@host'],
  ['https://user:violet\n@host', 'https://user:[masked]@host'],
  ['https://user:ghp_violet\nmeadow@host', 'https://user:[masked]@host'],
  ['https://user:violet\r\nmeadow@host/path', 'https://user:[masked]@host/path'],
  ['ghp_violetmeadow7\norchidplum99', '[masked]'],
  ['ghp_\nvioletmeadow7orchidplum99', '[masked]'],
  ['ghp_violetmeadow7orchidplum99\nnext', '[masked]\nnext'],
  ['ghp_violetmeadow7\r\norchidplum99.', '[masked].'],
];
const ordinary = ['https://host:8080/path\nnext paragraph', 'ghp_example\nnext steps',
  'https://example.invalid\n@someone', 'See https://host:8080\nfor details', 'https://host:8080\n@someone'];

it.each([...commands, ...wraps, ...ordinary.map(text => [text, text])])(
  'keeps the expected display at every cut of example %#', (input, expected) => {
    expect(screened(input)).toBe(expected);
    cuts('intro ' + input + '\nnext line ');
  });

it.each([...wraps, ...ordinary.map(text => [text, text])])(
  'resumes within a second around a possible wrap %#', (input, expected) => {
    const rest = '\nRead the next example and check the output. '.repeat(18);
    const raw = input + rest;
    let last = 0, longest = 0, shown = '';
    for (let i = 10; i <= raw.length; i += 10) {
      const preview = livePrefix(raw.slice(0, i), '', '') ?? shown;
      longest = Math.max(longest, (i - last) * 20); // 10 characters per 200 ms
      if (/\S/.test(preview.slice(shown.length))) last = i;
      shown = preview;
    }
    expect(longest).toBeLessThanOrEqual(1000);
    expect(shown.startsWith(expected + '\nRead')).toBe(true);
  });
