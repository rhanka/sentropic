// memory-check: copy, inspect and compare workstation memory folders
// (DESIGN.md section 4.4). No convert command: nothing is rewritten,
// old-prefix digests stay as they are. Uses only modules that ship
// with Node. Prints numbers and digests only -- never a text, a name,
// a key, a token, a path, an event id or an idempotency key.
import { createHash } from 'node:crypto';
import {
  closeSync, constants, chmodSync, fsyncSync, lstatSync, mkdirSync,
  mkdtempSync, openSync, readFileSync, readSync, readdirSync, realpathSync,
  rmSync, writeSync,
} from 'node:fs';

// The service Node still marks node:sqlite experimental; keep this
// tool's stderr to its own lines by silencing only that one notice.
const emitWarning = process.emitWarning.bind(process);
process.emitWarning = (warning, ...rest) => {
  const message = typeof warning === 'string' ? warning : String(warning?.message ?? warning?.name ?? '');
  if (message.includes('SQLite')) return undefined;
  return emitWarning(warning, ...rest);
};
const { DatabaseSync } = await import('node:sqlite');

class Refusal extends Error {
  constructor(code) { super(code); this.code = code; }
}
const fail = (code) => { throw new Refusal(code); };

// Minimal POSIX path helpers (the service runs on Linux; only
// node:fs, node:crypto and node:sqlite are imported).
function normalizeAbsolute(path) {
  const parts = [];
  for (const segment of String(path).split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') { parts.pop(); continue; }
    parts.push(segment);
  }
  return `/${parts.join('/')}`;
}
const absolutePath = (path) =>
  normalizeAbsolute(String(path).startsWith('/') ? String(path) : `${process.cwd()}/${path}`);
const joinPath = (...parts) => normalizeAbsolute(parts.map((part) => String(part)).join('/'));
const dirnamePath = (path) => {
  const absolute = absolutePath(path);
  const index = absolute.lastIndexOf('/');
  return index <= 0 ? '/' : absolute.slice(0, index);
};
const isInside = (child, parent) => child === parent || child.startsWith(`${parent}/`);
const lstatOrNull = (path) => {
  try { return lstatSync(path); } catch { return null; }
};
const realPathOrNull = (path) => {
  try { return realpathSync(path); } catch { return null; }
};

// The live memory folder, derived exactly like the service does
// (workstation/local/paths.ts): $XDG_STATE_HOME or ~/.local/state,
// then sentropic/mesh/memory.
function liveMemoryFolder() {
  const stateHome = process.env.XDG_STATE_HOME?.startsWith('/')
    ? process.env.XDG_STATE_HOME
    : process.env.HOME?.startsWith('/')
      ? `${process.env.HOME}/.local/state`
      : '/nonexistent-home';
  return joinPath(stateHome, 'sentropic', 'mesh', 'memory');
}
function isLiveFolder(path) {
  const live = liveMemoryFolder();
  if (absolutePath(path) === live) return true;
  const real = realPathOrNull(path);
  const liveReal = realPathOrNull(live);
  return real !== null && liveReal !== null && real === liveReal;
}

const sha256Text = (text) => createHash('sha256').update(String(text), 'utf8').digest('hex');
function hashFile(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const hash = createHash('sha256');
    const chunk = Buffer.alloc(65_536);
    let size = 0;
    let read;
    while ((read = readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      hash.update(chunk.subarray(0, read));
      size += read;
    }
    return { size, hash: hash.digest('hex') };
  } finally { closeSync(fd); }
}

// Private-node checks, same rules as memory-host/paths.ts: no link,
// own uid, no group/other permission, exactly one hard link.
function checkPrivateFolder(stats) {
  if (stats.uid !== process.geteuid?.() || (stats.mode & 0o077) !== 0) fail('not-private');
}
function checkPrivateFile(stats) {
  if (stats.uid !== process.geteuid?.() || (stats.mode & 0o077) !== 0 || stats.nlink !== 1) fail('not-private');
}

/** Sorted recursive listing of a folder. Relative paths use '/'. */
function walkTree(root, { enforcePrivate }) {
  const rootStats = lstatOrNull(root);
  if (rootStats === null) fail('source-missing');
  if (rootStats.isSymbolicLink()) fail('symbolic-link');
  if (!rootStats.isDirectory()) fail('source-not-folder');
  if (enforcePrivate) checkPrivateFolder(rootStats);
  const dirs = [];
  const files = [];
  const visit = (relative) => {
    const folder = relative === '' ? root : joinPath(root, relative);
    for (const name of readdirSync(folder).sort()) {
      const childRelative = relative === '' ? name : `${relative}/${name}`;
      const stats = lstatSync(joinPath(root, childRelative));
      if (stats.isSymbolicLink()) fail('symbolic-link');
      if (stats.isDirectory()) {
        if (enforcePrivate) checkPrivateFolder(stats);
        dirs.push(childRelative);
        visit(childRelative);
      } else if (stats.isFile()) {
        if (enforcePrivate) checkPrivateFile(stats);
        files.push(childRelative);
      } else fail('unsupported-file-type');
    }
  };
  visit('');
  return { dirs, files };
}

function copyFileBytes(source, target) {
  const input = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW);
  let output = -1;
  let copied = 0;
  try {
    output = openSync(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    const chunk = Buffer.alloc(65_536);
    let read;
    while ((read = readSync(input, chunk, 0, chunk.length, null)) > 0) {
      let written = 0;
      while (written < read) written += writeSync(output, chunk, written, read - written, null);
      copied += read;
    }
    fsyncSync(output);
  } finally {
    if (output >= 0) closeSync(output);
    closeSync(input);
  }
  chmodSync(target, 0o600);
  return copied;
}

const isHookSessionFile = (relative) =>
  relative === 'hook-sessions' || relative.startsWith('hook-sessions/');

/** Copy a whole tree, then verify every file but hook-sessions/. */
function treeCopy(source, target, { enforcePrivate }) {
  const tree = walkTree(source, { enforcePrivate });
  const before = new Map();
  for (const relative of tree.files) {
    if (isHookSessionFile(relative)) continue;
    before.set(relative, hashFile(joinPath(source, relative)));
  }
  mkdirSync(target, { mode: 0o700 });
  chmodSync(target, 0o700);
  for (const relative of tree.dirs) {
    mkdirSync(joinPath(target, relative), { mode: 0o700 });
    chmodSync(joinPath(target, relative), 0o700);
  }
  const copied = new Map();
  let bytes = 0;
  for (const relative of tree.files) {
    const count = copyFileBytes(joinPath(source, relative), joinPath(target, relative));
    copied.set(relative, count);
    bytes += count;
  }
  const after = walkTree(source, { enforcePrivate });
  const sameList = (a, b) => a.length === b.length && a.every((value, index) => value === b[index]);
  if (!sameList(tree.dirs.filter((r) => !isHookSessionFile(r)), after.dirs.filter((r) => !isHookSessionFile(r)))
    || !sameList(tree.files.filter((r) => !isHookSessionFile(r)), after.files.filter((r) => !isHookSessionFile(r)))) {
    fail('changed-during-copy');
  }
  for (const [relative, expected] of before) {
    const now = hashFile(joinPath(source, relative));
    if (now.hash !== expected.hash || now.size !== expected.size) fail('changed-during-copy');
    const copy = hashFile(joinPath(target, relative));
    if (copy.hash !== now.hash || copy.size !== now.size) fail('copy-mismatch');
  }
  for (const relative of tree.files) {
    if (!isHookSessionFile(relative)) continue;
    if (lstatSync(joinPath(target, relative)).size !== copied.get(relative)) fail('copy-mismatch');
  }
  return {
    files: tree.files, dirs: tree.dirs, bytes, before,
    hookFiles: tree.files.filter(isHookSessionFile).length,
  };
}

// The memory must be off before its live folder is copied. The
// setting of the service lives beside the memory folder
// (workstation/local/service.ts: modules.json, enabled by default
// when it is absent). A folder outside that layout is a copy
// already, so nothing writes to it and no setting applies.
function requireMemoryOff(source) {
  const settings = joinPath(dirnamePath(source), 'modules.json');
  const stats = lstatOrNull(settings);
  if (stats === null) {
    if (isLiveFolder(source)) fail('memory-enabled');
    return;
  }
  if (stats.isSymbolicLink()) fail('symbolic-link');
  if (!stats.isFile()) fail('modules-settings-invalid');
  checkPrivateFile(stats);
  let parsed;
  try { parsed = JSON.parse(readFileSync(settings, 'utf8')); } catch { fail('modules-settings-invalid'); }
  if (parsed?.schemaVersion !== 'sentropic.local-modules/v1' || !Array.isArray(parsed?.enabled)) {
    fail('modules-settings-invalid');
  }
  if (parsed.enabled.includes('memory')) fail('memory-enabled');
}

function copyCommand(from, to) {
  const source = absolutePath(from);
  const target = absolutePath(to);
  if (isInside(target, source) || isInside(source, target)) fail('overlapping-folders');
  if (lstatOrNull(target) !== null) fail('target-exists');
  const parent = lstatOrNull(dirnamePath(target));
  if (parent === null) fail('target-parent-missing');
  if (parent.isSymbolicLink() || !parent.isDirectory()) fail('target-parent-invalid');
  requireMemoryOff(source);
  let created = false;
  try {
    const result = treeCopy(source, target, { enforcePrivate: true });
    created = true;
    process.stdout.write(
      `copied files=${result.files.length} folders=${result.dirs.length} bytes=${result.bytes}\n`,
    );
    let index = 0;
    for (const relative of result.files) {
      if (isHookSessionFile(relative)) continue;
      const { size, hash } = result.before.get(relative);
      index += 1;
      process.stdout.write(`file ${index} bytes=${size} sha256=${hash}\n`);
    }
    if (result.hookFiles > 0) process.stdout.write(`hook-files=${result.hookFiles}\n`);
  } catch (error) {
    if (!created && lstatOrNull(target) !== null) rmSync(target, { recursive: true, force: true });
    throw error;
  }
}

// Every opening of a session.db writes to it (WAL recovery), so
// inspect and compare duplicate the folder first -- hashes included
// -- and only ever open the duplicate. The duplicate is removed.
function duplicateFolder(source) {
  const tmp = process.env.TMPDIR?.startsWith('/') ? process.env.TMPDIR : '/tmp';
  const staging = mkdtempSync(joinPath(tmp, 'memory-check-'));
  const root = joinPath(staging, 'folder');
  try {
    treeCopy(absolutePath(source), root, { enforcePrivate: false });
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  return { root, cleanup: () => rmSync(staging, { recursive: true, force: true }) };
}

/** Decision counts per workspace id from enrolment.json. Contents
 * (roots, mandates, token digests) are read and never printed. */
function readEnrolment(folder) {
  const file = joinPath(folder, 'enrolment.json');
  const byId = new Map();
  if (lstatOrNull(file) === null) return { byId, malformed: false };
  let parsed;
  try { parsed = JSON.parse(readFileSync(file, 'utf8')); } catch { return { byId, malformed: true }; }
  if (!Array.isArray(parsed?.workspaces)) return { byId, malformed: true };
  for (const workspace of parsed.workspaces) {
    if (typeof workspace?.workspaceId !== 'string') continue;
    byId.set(workspace.workspaceId, Array.isArray(workspace.decisions) ? workspace.decisions.length : 0);
  }
  return { byId, malformed: false };
}

function workspaceIdsOf(folder, enrolment) {
  const ids = new Set(enrolment.byId.keys());
  const workspaces = joinPath(folder, 'workspaces');
  if (lstatOrNull(workspaces)?.isDirectory()) {
    for (const name of readdirSync(workspaces)) ids.add(name);
  }
  return [...ids].sort();
}

const parseJsonOrNull = (text) => {
  try { return JSON.parse(text); } catch { return null; }
};
const parseCompound = (key) => {
  const parsed = parseJsonOrNull(key);
  return Array.isArray(parsed) && parsed.every((part) => typeof part === 'string') ? parsed : null;
};
const newProblems = () => ({
  structure: 0, holes: 0, digestMismatches: 0, missingReceipts: 0,
  missingTexts: 0, orphanEvents: 0, malformedRows: 0,
});
const totalProblems = (problems) => Object.values(problems).reduce((sum, n) => sum + n, 0);

// One workspace of one session.db, read from cm_scope_rows:
// scope ["scope","workstation-owner",<id>], entry keys are compound
// JSON keys, values are JSON. Records hold replay receipts and
// events, aggregates hold the cursor, chain rows hold the
// session-front outbox and the enrolment audit (session-front.ts,
// enrollment.ts, storage/sqlite/scope-rows.ts).
function parseDatabase(databaseFile, workspaceId) {
  const problems = newProblems();
  // Counts only (schema prefixes, formats, booleans): which digest
  // check fires on a real database. Never a value.
  const digestShape = {
    records: {},
    text: { events: 0, boundedPresent: 0, turnPresent: 0, equal: 0, boundedMatches: 0, turnMatches: 0 },
  };
  const result = { events: [], position: '0', decisions: 0, problems, digestShape };
  let db;
  try { db = new DatabaseSync(databaseFile); } catch { problems.structure += 1; return result; }
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
    if (!tables.some((row) => row.name === 'cm_scope_rows')) { problems.structure += 1; return result; }
    const scopeKey = JSON.stringify(['scope', 'workstation-owner', workspaceId]);
    const rows = db.prepare(
      'SELECT kind, entry_key, seq, value FROM cm_scope_rows WHERE scope_key = ? ORDER BY rowid',
    ).all(scopeKey);
    const replays = new Map();
    const eventRecords = new Map();
    const chains = new Map();
    const chainRecords = new Map();
    let positionRaw = null;
    for (const row of rows) {
      const keyText = typeof row.entry_key === 'string' ? parseJsonOrNull(row.entry_key) : null;
      const value = typeof row.value === 'string' ? parseJsonOrNull(row.value) : null;
      if (typeof keyText !== 'string' || value === null || typeof value !== 'object') {
        problems.malformedRows += 1;
        continue;
      }
      if (row.kind === 'chain') { chains.set(keyText, value); continue; }
      if (row.kind === 'chain-record') {
        if (!chainRecords.has(keyText)) chainRecords.set(keyText, new Map());
        chainRecords.get(keyText).set(Number(row.seq), value);
        continue;
      }
      const parts = parseCompound(keyText);
      if (parts === null) { problems.malformedRows += 1; continue; }
      // On-disk kinds are the MAP_KINDS keys of storage/sqlite/scope-rows.ts:
      // 'record' and 'aggregate' (singular), not the map field names.
      if (row.kind === 'record') {
        const data = value.bytes?.data;
        const prefix = `${parts[0]}/${parts[1]}`;
        const slot = digestShape.records[prefix] ??= { checked: 0, mismatched: 0, formats: {} };
        slot.formats[String(value.bytes?.format)] = true;
        // Writers prefix the digest with `sha256:` (session-front record())
        // or store the bare hex (session-db/entries.ts session-entry
        // records); the digest itself must match either way.
        const storedDigest = typeof value.contentHash === 'string'
          ? value.contentHash.replace(/^sha256:/, '') : null;
        if (typeof data === 'string' && typeof value.contentHash === 'string') {
          slot.checked += 1;
          if (storedDigest !== sha256Text(data)) slot.mismatched += 1;
        }
        if (typeof data === 'string' && typeof value.contentHash === 'string'
          && storedDigest !== sha256Text(data)) problems.digestMismatches += 1;
        if (parts[0] === 'session-front' && parts[1] === 'replay-v1' && parts[2] === 'event') {
          replays.set(parts[3], value);
        } else if (parts[0] === 'session-front' && parts[1] === 'event-v1') {
          eventRecords.set(parts[2], value);
        }
      } else if (row.kind === 'aggregate'
        && parts[0] === 'session-front' && parts[1] === 'cursor-v1') {
        positionRaw = typeof value.value?.data === 'string' ? value.value.data : null;
        if (positionRaw === null) problems.malformedRows += 1;
      }
    }
    for (const [chainId, records] of chainRecords) {
      if (!chains.has(chainId)) problems.holes += 1;
      else if (records.size !== chains.get(chainId).length) problems.holes += 1;
    }
    for (const [chainId, chain] of chains) {
      const records = chainRecords.get(chainId) ?? new Map();
      let expectedHead = null;
      for (let seq = 0; seq < (chain.length ?? 0); seq += 1) {
        const record = records.get(seq);
        if (record === undefined || record.seq !== seq) { problems.holes += 1; continue; }
        if (typeof record.bytes !== 'string' || sha256Text(record.bytes) !== record.hash) problems.holes += 1;
        expectedHead = record.hash;
      }
      if (chain.head !== expectedHead) problems.holes += 1;
      if (!/^\d+$/.test(String(chain.allocation ?? '')) || Number(chain.allocation) < (chain.length ?? 0)) {
        problems.holes += 1;
      }
    }
    result.decisions = chainRecords.get('memory-workspace-enrollment-audit')?.size ?? 0;
    const units = [...(chainRecords.get('session-front-outbox') ?? new Map()).entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, record]) => parseJsonOrNull(record.bytes))
      .filter((unit) => unit !== null && typeof unit === 'object');
    let lastCursor = null;
    const referenced = new Set();
    for (const unit of units) {
      if (!/^\d+$/.test(String(unit.cursor ?? ''))) { problems.holes += 1; continue; }
      if (lastCursor !== null && BigInt(unit.cursor) <= lastCursor) problems.holes += 1;
      lastCursor = BigInt(unit.cursor);
      if (unit.kind !== 'event') continue;
      const replay = replays.get(unit.idempotencyKey);
      const replayData = replay === undefined ? null : parseJsonOrNull(replay.bytes?.data ?? '');
      const receipt = replayData?.receipt ?? null;
      if (receipt === null || receipt.transactionReceiptDigest !== unit.transactionReceiptDigest
        || typeof receipt.eventRecordId !== 'string') {
        problems.missingReceipts += 1;
        continue;
      }
      referenced.add(receipt.eventRecordId);
      const stored = eventRecords.get(receipt.eventRecordId);
      if (stored === undefined) { problems.missingReceipts += 1; continue; }
      const parsed = parseJsonOrNull(stored.bytes?.data ?? '');
      const event = parsed?.event;
      if (event === null || event === undefined || typeof event !== 'object') {
        problems.digestMismatches += 1;
        continue;
      }
      const payload = event.payload ?? {};
      const citation = payload.sessionCitation ?? {};
      const recorded = typeof citation.contentDigest === 'string'
        ? citation.contentDigest.replace(/^sha256:/, '') : null;
      const boundedText = typeof payload.boundedTurnText === 'string' ? payload.boundedTurnText : null;
      const turnText = typeof parsed.turnText?.text === 'string' ? parsed.turnText.text : null;
      const candidates = [boundedText, turnText].filter((text) => text !== null);
      digestShape.text.events += 1;
      if (boundedText !== null) digestShape.text.boundedPresent += 1;
      if (turnText !== null) digestShape.text.turnPresent += 1;
      if (boundedText !== null && turnText !== null && boundedText === turnText) digestShape.text.equal += 1;
      if (recorded !== null && boundedText !== null && sha256Text(boundedText) === recorded) digestShape.text.boundedMatches += 1;
      if (recorded !== null && turnText !== null && sha256Text(turnText) === recorded) digestShape.text.turnMatches += 1;
      if (candidates.length === 0) problems.missingTexts += 1;
      for (const text of candidates) {
        if (recorded === null || sha256Text(text) !== recorded) problems.digestMismatches += 1;
      }
      if (candidates.length === 2 && candidates[0] !== candidates[1]) problems.digestMismatches += 1;
      result.events.push({
        idempotencyKey: String(unit.idempotencyKey),
        occurredAt: typeof event.occurredAt === 'string' ? event.occurredAt : '',
        sessionRef: String(event.sessionRef ?? citation.sessionId ?? ''),
        entryId: typeof citation.entryId === 'string' ? citation.entryId : '',
        ordinal: citation.ordinal ?? null,
        recordedDigest: recorded ?? '',
        textDigest: candidates.length > 0 ? sha256Text(candidates[0]) : (recorded ?? ''),
        hostId: String(payload.hostId ?? ''),
        speakerRole: String(payload.speakerRole ?? ''),
      });
    }
    for (const eventRecordId of eventRecords.keys()) {
      if (!referenced.has(eventRecordId)) problems.orphanEvents += 1;
    }
    if (positionRaw !== null && /^\d+$/.test(positionRaw)) {
      result.position = positionRaw;
      if (lastCursor !== null && BigInt(positionRaw) !== lastCursor) problems.holes += 1;
      if (lastCursor === null && positionRaw !== '0') problems.holes += 1;
    } else if (positionRaw !== null) {
      problems.holes += 1;
      result.position = 'invalid';
    }
    return result;
  } catch {
    problems.structure += 1;
    return result;
  } finally {
    db.close();
  }
}

/** texts-sha256: SHA-256 over the hex text digest of every event,
 * in chain order, each followed by a newline. */
function textsDigest(events) {
  const hash = createHash('sha256');
  for (const event of events) hash.update(`${event.textDigest}\n`, 'utf8');
  return hash.digest('hex');
}

function inspectCommand(folder) {
  if (isLiveFolder(folder)) fail('live-folder');
  const duplicate = duplicateFolder(folder);
  try {
    const enrolment = readEnrolment(duplicate.root);
    const workspaceIds = workspaceIdsOf(duplicate.root, enrolment);
    let problemsTotal = enrolment.malformed ? 1 : 0;
    let eventsTotal = 0;
    workspaceIds.forEach((workspaceId, index) => {
      const databaseFile = joinPath(duplicate.root, 'workspaces', workspaceId, 'session.db');
      let parsed;
      let missingDatabase = 0;
      if (lstatOrNull(databaseFile) === null) {
        parsed = { events: [], position: '0', decisions: 0, problems: newProblems() };
        missingDatabase = 1;
      } else {
        parsed = parseDatabase(databaseFile, workspaceId);
      }
      const problems = totalProblems(parsed.problems) + missingDatabase;
      problemsTotal += problems;
      eventsTotal += parsed.events.length;
      const dates = parsed.events.map((event) => event.occurredAt).filter((date) => date !== '').sort();
      const sessions = new Set(parsed.events.map((event) => event.sessionRef).filter((ref) => ref !== '')).size;
      const fileDecisions = enrolment.byId.get(workspaceId);
      process.stdout.write(
        `folder ${index + 1} events=${parsed.events.length} sessions=${sessions} `
        + `first=${dates[0] ?? 'none'} last=${dates[dates.length - 1] ?? 'none'} `
        + `position=${parsed.position} decisions=${parsed.decisions} `
        + `file-decisions=${fileDecisions ?? 'none'} texts-sha256=${textsDigest(parsed.events)} `
        + `holes=${parsed.problems.holes} digest-mismatches=${parsed.problems.digestMismatches} `
        + `missing-receipts=${parsed.problems.missingReceipts} missing-texts=${parsed.problems.missingTexts} `
        + `orphan-events=${parsed.problems.orphanEvents} malformed-rows=${parsed.problems.malformedRows} `
        + `structure=${parsed.problems.structure} missing-database=${missingDatabase}\n`,
      );
      const ds = parsed.digestShape;
      if (ds) {
        const rec = Object.entries(ds.records)
          .map(([prefix, slot]) => `${prefix}:checked=${slot.checked},mismatched=${slot.mismatched},formats=${Object.keys(slot.formats).join('|')}`)
          .join(' ');
        process.stdout.write(
          `digestshape folder=${index + 1} records[${rec}] textEvents=${ds.text.events} `
          + `boundedPresent=${ds.text.boundedPresent} turnPresent=${ds.text.turnPresent} equal=${ds.text.equal} `
          + `boundedMatches=${ds.text.boundedMatches} turnMatches=${ds.text.turnMatches}\n`,
        );
      }
    });
    if (workspaceIds.length === 0) problemsTotal += 1;
    process.stdout.write(`folders=${workspaceIds.length} events=${eventsTotal} problems=${problemsTotal}\n`);
    return problemsTotal > 0 ? 1 : 0;
  } finally {
    duplicate.cleanup();
  }
}

function loadSide(folder) {
  const duplicate = duplicateFolder(folder);
  try {
    const enrolment = readEnrolment(duplicate.root);
    const side = new Map();
    for (const workspaceId of workspaceIdsOf(duplicate.root, enrolment)) {
      const databaseFile = joinPath(duplicate.root, 'workspaces', workspaceId, 'session.db');
      const parsed = lstatOrNull(databaseFile) === null
        ? { events: [] }
        : parseDatabase(databaseFile, workspaceId);
      side.set(workspaceId, parsed.events.map((event) => ({
        identity: sha256Text(event.idempotencyKey),
        fingerprint: sha256Text(JSON.stringify([
          event.occurredAt, event.sessionRef, event.entryId, event.ordinal,
          event.recordedDigest, event.textDigest, event.hostId, event.speakerRole,
        ])),
      })));
    }
    return side;
  } finally {
    duplicate.cleanup();
  }
}

function compareCommand(beforeFolder, afterFolder) {
  const before = loadSide(beforeFolder);
  const after = loadSide(afterFolder);
  const workspaceIds = [...new Set([...before.keys(), ...after.keys()])].sort();
  const totals = { before: 0, after: 0, missing: 0, changed: 0, added: 0, reordered: 0 };
  workspaceIds.forEach((workspaceId, index) => {
    const listBefore = before.get(workspaceId) ?? [];
    const listAfter = after.get(workspaceId) ?? [];
    totals.before += listBefore.length;
    totals.after += listAfter.length;
    const afterByIdentity = new Map(listAfter.map((event) => [event.identity, event]));
    const beforeIdentities = new Set(listBefore.map((event) => event.identity));
    let missing = 0;
    let changed = 0;
    for (const event of listBefore) {
      const counterpart = afterByIdentity.get(event.identity);
      if (counterpart === undefined) {
        missing += 1;
        process.stdout.write(`folder ${index + 1} missing sha256=${event.identity}\n`);
      } else if (counterpart.fingerprint !== event.fingerprint) {
        changed += 1;
        process.stdout.write(
          `folder ${index + 1} changed sha256=${event.identity} `
          + `before=${event.fingerprint.slice(0, 16)} after=${counterpart.fingerprint.slice(0, 16)}\n`,
        );
      }
    }
    let added = 0;
    for (const event of listAfter) {
      if (!beforeIdentities.has(event.identity)) added += 1;
    }
    const commonBefore = listBefore.filter((event) => afterByIdentity.has(event.identity));
    const commonAfter = listAfter.filter((event) => beforeIdentities.has(event.identity));
    let reordered = 0;
    commonBefore.forEach((event, position) => {
      if (commonAfter[position]?.identity !== event.identity) {
        reordered += 1;
        process.stdout.write(`folder ${index + 1} reordered sha256=${event.identity}\n`);
      }
    });
    totals.missing += missing;
    totals.changed += changed;
    totals.added += added;
    totals.reordered += reordered;
    process.stdout.write(
      `folder ${index + 1} before=${listBefore.length} after=${listAfter.length} `
      + `missing=${missing} changed=${changed} added=${added} reordered=${reordered}\n`,
    );
  });
  process.stdout.write(
    `folders=${workspaceIds.length} before=${totals.before} after=${totals.after} `
    + `missing=${totals.missing} changed=${totals.changed} added=${totals.added} reordered=${totals.reordered}\n`,
  );
  return totals.missing + totals.changed + totals.reordered > 0 ? 1 : 0;
}

function main() {
  const [command, first, second, ...rest] = process.argv.slice(2);
  try {
    if (command === 'copy' && first !== undefined && second !== undefined && rest.length === 0) {
      copyCommand(first, second);
      return 0;
    }
    if (command === 'inspect' && first !== undefined && second === undefined) {
      return inspectCommand(first);
    }
    if (command === 'compare' && first !== undefined && second !== undefined && rest.length === 0) {
      return compareCommand(first, second);
    }
    process.stderr.write('usage: memory-check copy <from> <to>, inspect <folder>, compare <before> <after>\n');
    return 2;
  } catch (error) {
    if (error instanceof Refusal) process.stderr.write(`refused: ${error.code}\n`);
    else process.stderr.write('error: unexpected\n');
    return 1;
  }
}

process.exitCode = main();
