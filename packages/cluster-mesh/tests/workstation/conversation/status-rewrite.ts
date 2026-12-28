import { readFileSync, renameSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { onTestFinished, vi } from 'vitest';
import * as transcript from '../../../src/workstation/conversation/transcript-file.js';
import type { FakeClaude } from './fixtures.js';

export const rewrites = ['truncate', 'short read', 'rename'] as const;

export function statusPath(claude: FakeClaude) {
  return join(claude.env.HOME, '.claude', 'sessions', claude.pid + '.json');
}

/** Put a rewrite at a chosen file-read boundary, with real files and no timers. */
export function rewriteStatus(claude: FakeClaude, kind: typeof rewrites[number], remaining = 1) {
  const path = statusPath(claude);
  const open = transcript.withFile;
  const previous = readFileSync(path);
  const next = { ...JSON.parse(previous.toString()), name: 'new', status: 'busy' };
  const spy = vi.spyOn(transcript, 'withFile').mockImplementation(async (file, use) => {
    if (file.path !== path || remaining <= 0) return open(file, use);
    remaining--;
    if (kind === 'rename') {
      writeFileSync(path + '.next', JSON.stringify(next));
      renameSync(path + '.next', path);
      return open(file, use);
    }
    if (kind === 'short read') {
      return open(file, async (handle, size, mtime) => {
        // The rewritten row can be valid JSON and still be shorter than stat.
        writeFileSync(path, JSON.stringify(next));
        try { return await use(handle, size, mtime); }
        finally { if (remaining > 0) writeFileSync(path, previous); }
      });
    }
    truncateSync(path, 0);
    try { return await open(file, use); }
    finally { if (remaining === 0) writeFileSync(path, JSON.stringify(next)); }
  });
  onTestFinished(() => spy.mockRestore());
  return spy;
}
