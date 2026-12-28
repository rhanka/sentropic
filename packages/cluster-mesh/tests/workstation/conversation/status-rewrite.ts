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
export function rewriteStatus(claude: FakeClaude, kind: typeof rewrites[number], active = () => true) {
  const path = statusPath(claude);
  const open = transcript.withFile;
  const previous = readFileSync(path);
  const next = { ...JSON.parse(previous.toString()), name: 'new', status: 'busy' };
  let pending = true;
  const spy = vi.spyOn(transcript, 'withFile').mockImplementation(async (file, use) => {
    if (file.path !== path || !pending || !active()) return open(file, use);
    pending = false;
    if (kind === 'rename') {
      writeFileSync(path + '.next', JSON.stringify(next));
      renameSync(path + '.next', path);
      return open(file, use);
    }
    if (kind === 'short read') {
      return open(file, async (handle, size, mtime) => {
        const sample = handle.stat.bind(handle);
        // Shorten the row after the reader has sampled the open handle.
        const change = vi.spyOn(handle, 'stat').mockImplementationOnce(async () => {
          const before = await sample({ bigint: true });
          writeFileSync(path, JSON.stringify(next));
          return before;
        });
        try { return await use(handle, size, mtime); }
        finally { change.mockRestore(); }
      });
    }
    truncateSync(path, 0);
    try { return await open(file, use); }
    finally { writeFileSync(path, JSON.stringify(next)); }
  });
  onTestFinished(() => spy.mockRestore());
  return spy;
}
