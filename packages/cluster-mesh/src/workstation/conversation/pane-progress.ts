import { lstat, opendir, realpath } from 'node:fs/promises';
import { join } from 'node:path';

/** Only metadata of direct agent files. Inconclusive reads disable alarms. */
export async function agentProgress(transcript: string) {
  const path = join(transcript.replace(/\.jsonl$/, ''), 'subagents');
  let latest = 0;
  let count = 0;
  try {
    if (await realpath(path) !== path) return;
    const dir = await opendir(path);
    for await (const entry of dir) {
      if (++count > 256) return;
      if (!entry.name.endsWith('.jsonl')) continue;
      const file = await lstat(join(path, entry.name));
      if (!file.isFile() || file.uid !== process.getuid?.() || file.nlink !== 1) return;
      latest = Math.max(latest, Math.floor(file.mtimeMs));
    }
    return latest;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !count) return 0;
  }
}


type Summary = Record<string, unknown>;
const measures = ['contextUsed', 'quota', 'lastProgressAt'];

export function changedMeasures(previous: Summary | undefined, next: Summary) {
  return measures.some(key => JSON.stringify(previous?.[key]) !== JSON.stringify(next[key]));
}

export function minuteUpdate(previous: Summary | undefined, next: Summary, elapsed: number): Summary {
  if (!previous || elapsed < 0 || elapsed >= 60000 || previous.shareRevision !== next.shareRevision) return next;
  const result = { ...next };
  for (const key of measures) {
    if (!(key in next)) continue; // loss of evidence clears the figure immediately
    if (!(key in previous)) delete result[key];
    else if (key === 'quota' && Array.isArray(previous.quota) && Array.isArray(next.quota)) {
      const fresh = next.quota;
      const kept = previous.quota.filter(old => fresh.some(w => w.kind === old.kind && w.reset === old.reset));
      if (kept.length) result.quota = kept;
      else delete result.quota;
    } else result[key] = previous[key];
  }
  return result;
}
