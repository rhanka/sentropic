import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { dirname } from 'node:path';

async function document(path: string): Promise<string | null> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!handle) return null;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.uid !== process.getuid?.() || info.size > 1024 * 1024) throw new Error('unsafe store');
    return await handle.readFile('utf8');
  } finally { await handle.close(); }
}

function absent(path: string): Promise<boolean> {
  return lstat(path).then(() => false, error => error.code === 'ENOENT');
}

interface GateFiles {
  share: string;
  exclusion: string;
  lock: string;
  serving: string;
  kill: string;
}

/** A concurrent store write yielded no decision. A refusal returns false. */
export class ShareUpdateInProgress extends Error {}

/** A snapshot may authorize a read. For delivery, callers register with
 * withHandoff before this read and stay registered through socket.send. */
export async function checkStores(files: GateFiles, accepts: (share: string, exclusion: string | null) => boolean) {
  const stamp = async () => {
    const dir = await lstat(dirname(files.share), { bigint: true });
    if (!dir.isDirectory() || dir.uid !== BigInt(process.getuid!())) throw new Error('unsafe directory');
    return [dir.dev, dir.ino, dir.ctimeNs].join('/');
  };
  try {
    const before = await stamp();
    const [share, exclusion, serving] = await Promise.all([
      document(files.share), document(files.exclusion), document(files.serving),
    ]);
    if (!share || !accepts(share, exclusion)) return false;
    if (serving !== null) {
      const latch = JSON.parse(serving);
      if (latch.version !== 1 || latch.serving !== true) return false;
    }
    if (!await absent(files.kill)) return false;
    if (await absent(files.lock) && before === await stamp()) return true;
  } catch { return false; }
  // The caller retries a racing write on the next poll, without draining its queue.
  throw new ShareUpdateInProgress('share update in progress');
}
