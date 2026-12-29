import { isAbsolute } from "node:path";
import type { LocalCliDeps } from "../local/cli.js";
import { createLocalStore } from "../local/h2a/runtime/local-files/store.js";
import { runFollow, type FollowNotice } from "./follow.js";
import { PAGES_ARTIFACT_ID, pagesNoticeText, sendPagesNotice } from "./notice.js";
import { askFollow, FOLLOW_INSTANCE_ID } from "./question.js";
import { checkFollowStart, FollowStartError } from "./start.js";

export const FOLLOW_USAGE = "Usage: cluster-mesh pages follow --site <origin> --page <artifactId> --as <instance> [--once] [--root <folder>]";

interface FollowArgs {
  readonly origin: string;
  readonly artifactId: string;
  readonly instance: string;
  readonly once: boolean;
  readonly root?: string;
}

function parseFollowArgs(argv: readonly string[]): FollowArgs | undefined {
  let site: string | undefined;
  let page: string | undefined;
  let instance: string | undefined;
  let root: string | undefined;
  let once = false;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "--once") {
      if (once) return undefined;
      once = true;
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) return undefined;
    index++;
    if (arg === "--site" && site === undefined) site = value;
    else if (arg === "--page" && page === undefined) page = value;
    else if (arg === "--as" && instance === undefined) instance = value;
    else if (arg === "--root" && root === undefined) root = value;
    else return undefined;
  }
  if (site === undefined || page === undefined || instance === undefined) return undefined;
  let url: URL;
  try { url = new URL(site); } catch { return undefined; }
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    return undefined;
  }
  if (!PAGES_ARTIFACT_ID.test(page) || !FOLLOW_INSTANCE_ID.test(instance)) return undefined;
  if (root !== undefined && !isAbsolute(root)) return undefined;
  return { origin: url.origin, artifactId: page, instance, once, ...(root !== undefined ? { root } : {}) };
}

/**
 * `cluster-mesh pages follow ...`: refuse to start when a message could not be
 * delivered, never print the key before Pages answers, and end by itself.
 */
export async function runPagesFollowCommand(
  argv: readonly string[],
  deps: Pick<LocalCliDeps, "env" | "out" | "err" | "stop">
): Promise<number> {
  const args = parseFollowArgs(argv);
  if (!args) {
    deps.err(FOLLOW_USAGE);
    return 2;
  }
  let started: ReturnType<typeof checkFollowStart>;
  try {
    started = checkFollowStart({
      env: deps.env, instance: args.instance, origin: args.origin, artifactId: args.artifactId,
      ...(args.root !== undefined ? { root: args.root } : {})
    });
  } catch (error) {
    deps.err(error instanceof FollowStartError ? error.code : "follow-start-failed");
    return 1;
  }
  const { signer, publicKey } = started;
  try {
    return await runFollow({
      signal: deps.stop(),
      once: args.once,
      ask: (stored, signal) => askFollow({
        origin: args.origin, artifactId: args.artifactId, instance: args.instance,
        privateKeyPem: signer.privateKeyPem, stored, signal
      }),
      write: (notice) => {
        const store = createLocalStore({ root: started.root, initialize: false, disableConsentHistoryMaintenance: true });
        sendPagesNotice({
          store, signer, origin: args.origin, artifactId: args.artifactId,
          waiting: notice.waiting, latest: notice.latest
        });
      },
      onFirstContact: (answer) => {
        if (answer.kind !== "unknown") return;
        deps.out("pages follow: the key is not accepted yet for this page.");
        deps.out(`Public key: ${publicKey}`);
        deps.out(`Call artifacts_comments_follow {"artifactId":"${args.artifactId}","key":"${publicKey}"} from the page owner account, then leave this command running.`);
        deps.out("It ends by itself after 10 minutes without an answer from Pages.");
      },
      ...(args.once ? {
        onNotice: (notice: FollowNotice) => {
          deps.out(pagesNoticeText({ origin: args.origin, artifactId: args.artifactId, waiting: notice.waiting }));
        }
      } : {})
    });
  } catch {
    deps.err("internal-error");
    return 1;
  }
}
