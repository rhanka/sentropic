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

/** A gap discards the run. Never put these observations on the trunk. */
export class QuietPolls {
  private nextSample = 0;
  private sample?: Promise<number | undefined>;
  private source?: string;

  // Only the silent observer waits for this result. Publication never does.
  sampleAgents(path: string, now: number) {
    if (!this.sample || this.source !== path || now >= this.nextSample) {
      this.source = path;
      this.nextSample = now + 60_000;
      this.sample = agentProgress(path);
    }
    return this.sample;
  }

  private token?: string;
  private at = 0;
  private count = 0;
  constructor(private readonly log: (word: 'stalled' | 'stuck') => void = word => console.info(word)) {}

  observe(now: number, token: string, working: boolean, open: boolean, plugin: boolean) {
    if (now < this.at) {
      this.count = 0;
      this.at = now;
      return;
    }
    const gap = now - this.at;
    const continuous = gap >= 1900 && gap < 4000 && this.token === token;
    this.at = now;
    this.token = token;
    this.count = working && !open && plugin ? (continuous ? this.count + 1 : 1) : 0;
    if (this.count === 150) this.log('stalled');
    if (this.count === 300) this.log('stuck');
  }
}

type Summary = Record<string, unknown>;
const measures = ['contextUsed', 'quota', 'lastProgressAt'];

export function changedMeasures(previous: Summary | undefined, next: Summary) {
  return measures.some(key => JSON.stringify(previous?.[key]) !== JSON.stringify(next[key]));
}

export function minuteUpdate(previous: Summary | undefined, next: Summary, elapsed: number): Summary {
  if (!previous || elapsed < 0 || elapsed >= 60000 || previous.shareRevision !== next.shareRevision ||
      previous.seat !== next.seat) return next;
  const result = { ...next };
  for (const key of measures) {
    if (!(key in next)) continue; // loss of evidence clears the figure immediately
    if (!(key in previous)) continue;
    if (key === 'quota' && Array.isArray(previous.quota) && Array.isArray(next.quota)) {
      const old = previous.quota;
      result.quota = next.quota.map(w => old.find(item => item.kind === w.kind && item.reset === w.reset) ?? w);
    } else result[key] = previous[key];
  }
  return result;
}
