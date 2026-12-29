/**
 * `h2a remote on --all`: every running session of this workstation, in one
 * question and one write. The list is read once, shown once, and only what was
 * shown can be written.
 */
import type { Cli } from "../../../../conversation/adapters/contract.js";
import type { RemoteEnvironment } from "../../../remote-setting.js";
import { sanitizeDisplayScalar } from "./catalogue.js";
import type { RemoteNativeInventory, RemoteNativeInventoryReader, RemoteNativeSessionSnapshot } from "./catalogue-watch.js";

export const INVENTORY_EXTRA_READS = 5;
export const INVENTORY_RETRY_DELAY_MS = 500;
const NAME_MAX_CHARS = 40;
/** Six characters of the confirmation alphabet standing alone, as the real code does. */
const FALSE_CODE = /(?<![\p{L}\p{N}])[A-HJ-NP-Z2-9]{6}(?![\p{L}\p{N}])/u;

const defaultSleep = (ms: number): Promise<void> => new Promise(resolve => { setTimeout(resolve, ms); });

/** A loaded workstation can miss the reader's own limit. Never answer with a partial list. */
export async function readCompleteInventory(read: RemoteNativeInventoryReader, env: RemoteEnvironment,
  sleep: (ms: number) => Promise<void> = defaultSleep): Promise<RemoteNativeInventory | null> {
  for (let extra = 0; ; extra += 1) {
    try {
      const inventory = await read({ env });
      if (inventory.complete) return inventory;
    } catch { /* Read again like an incomplete answer. */ }
    if (extra === INVENTORY_EXTRA_READS) return null;
    await sleep(INVENTORY_RETRY_DELAY_MS);
  }
}

/** Evidence of the one conversation a terminal shows, and the tool that wrote it. */
export interface ConversationProof {
  readonly tool: Cli;
  readonly value: string;
}

/**
 * The only place that chooses what a listed session shares. To mark another
 * tool as a conversation, accept its proof here.
 */
export function listedKind(proof: ConversationProof | undefined, liveChat: boolean): "conversation" | "terminal" {
  return liveChat && proof?.tool === "claude" ? "conversation" : "terminal";
}

/** A name that can only be a short text on one line, or nothing. */
export function printableName(value: string | undefined): string | undefined {
  const text = sanitizeDisplayScalar(value)?.replace(/\p{Cf}/gu, "").replace(/\s+/gu, " ").trim();
  if (!text || /\p{Cs}/u.test(text)) return undefined;
  const chars = [...text];
  const cut = chars.length > NAME_MAX_CHARS ? `${chars.slice(0, NAME_MAX_CHARS - 1).join("")}…` : text;
  return FALSE_CODE.test(cut.normalize("NFKC")) ? undefined : cut;
}

/** The workstation's own time, to the minute. */
function localMinute(at: number | undefined): string {
  const date = new Date(at ?? NaN);
  if (Number.isNaN(date.getTime())) return "unknown";
  const two = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

export function sessionDetail(owner: RemoteNativeSessionSnapshot, sid: string): string {
  return `pid ${owner.pid ?? "unknown"}, since ${localMinute(owner.startedAt)}, ${sid}`;
}
