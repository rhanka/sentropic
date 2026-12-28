import { readFileSync, renameSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { onTestFinished, vi } from 'vitest';
import * as transcript from '../../../src/workstation/conversation/transcript-file.js';
import type { FakeClaude } from './fixtures.js';

/** Each of these made the reader lose the row before it read it again. */
export const rewrites = ['truncate', 'longer row', 'rename'] as const;
type Rewrite = typeof rewrites[number] | 'shorter row';

export function statusPath(claude: FakeClaude) {
  return join(claude.env.HOME, '.claude', 'sessions', claude.pid + '.json');
}

/** Put a rewrite at a chosen file-read boundary, with real files and no timers. */
export function rewriteStatus(claude: FakeClaude, kind: Rewrite, active = () => true) {
  const path = statusPath(claude);
  const open = transcript.withFile;
  const previous = readFileSync(path);
  const next = { ...JSON.parse(previous.toString()), name: kind === 'longer row' ? 'new'.repeat(100) : 'new', status: 'busy' };
  let pending = true;
  const spy = vi.spyOn(transcript, 'withFile').mockImplementation(async (file, use) => {
    if (file.path !== path || !pending || !active()) return open(file, use);
    pending = false;
    if (kind === 'rename') {
      writeFileSync(path + '.next', JSON.stringify(next));
      renameSync(path + '.next', path);
      return open(file, use);
    }
    if (kind === 'longer row' || kind === 'shorter row') {
      return open(file, async (handle, size, mtime) => {
        const read = handle.read.bind(handle);
        // Rewrite the row in place once the reader has sampled its old size.
        const change = vi.spyOn(handle, 'read').mockImplementationOnce((async (...args: [Buffer, number, number, number]) => {
          writeFileSync(path, JSON.stringify(next));
          return read(...args);
        }) as never);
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
