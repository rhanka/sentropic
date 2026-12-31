import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

test('only named sites can be granted, none are required, and extension pages cannot connect', async () => {
  const manifest = JSON.parse(await readFile('artifacts-candidate/sessions-ia/manifest.json', 'utf8'));
  assert.deepEqual(manifest.permissions, ['storage', 'scripting', 'sidePanel', 'alarms', 'activeTab']);
  assert.deepEqual(manifest.optional_host_permissions, [
    'https://copilot.cloud.microsoft/*', 'https://copilot.cloud.microsoft.mcas.ms/*',
    'https://m365.cloud.microsoft/*', 'https://copilot.microsoft.com/*', 'https://chatgpt.com/*',
    'https://gemini.google.com/*', 'https://claude.ai/*', 'https://chat.mistral.ai/*',
  ]);
  assert.equal(manifest.host_permissions, undefined);
  assert.equal(manifest.externally_connectable, undefined);
  assert.equal(manifest.content_scripts, undefined);
  assert.match(manifest.content_security_policy.extension_pages, /(?:^|;)\s*connect-src 'none'(?:;|$)/);
});

test('the packaged page script has no network calls', async () => {
  const code = await readFile('artifacts-candidate/sessions-ia/page.js', 'utf8');
  assert.doesNotMatch(code, /\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon)\s*\(/);
});
