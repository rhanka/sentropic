import { isAbsolute } from "node:path";
import type { LocalCliDeps } from "../local/cli.js";
import { createLocalStore } from "../local/h2a/runtime/local-files/store.js";
import { runFollow, type FollowEndReason, type FollowNotice } from "./follow.js";
import { PAGES_ARTIFACT_ID, pagesNoticeText, sendPagesNotice } from "./notice.js";
import { askFollow, FOLLOW_INSTANCE_ID } from "./question.js";
import { checkFollowStart, FollowStartError } from "./start.js";

export const FOLLOW_USAGE = "Usage: cluster-mesh pages follow --site <origin> --page <artifactId> --as <instance> [--once] [--root <folder>]";

/** One fixed sentence per ending of the loop: the end of the command is the only signal a session gets. */
export const FOLLOW_END_MESSAGES: Readonly<Record<FollowEndReason, string>> = {
  stopped: "pages follow: stopped.",
  "no-answer": "pages follow: no accepted answer from Pages within 10 minutes: ask the owner before following again.",
  lifetime: "pages follow: ended after 110 minutes: start the same command again.",
  receipt: "pages follow: the notice is written and Pages confirmed it: start the same command again.",
  "receipt-failed": "pages follow: the notice is written but Pages did not confirm it: start the same command again.",
  "receipt-refused": "pages follow: the notice is written but Pages refused the receipt: start the same command again.",
  "write-failed": "pages follow: the notice could not be written four times in a row: ask the owner before following again.",
  ended: "pages follow: this follow has ended, or another session took it: ask the owner before following again.",
  "bad-time": "pages follow: the clock of this workstation is refused by Pages: correct the clock, then start the same command again.",
  "start-failed": "pages follow: Pages did not answer the first question three times: start the same command again when Pages answers.",
  invalid_request: "pages follow: Pages refused the question as invalid: ask the owner before following again.",
  bad_signature: "pages follow: Pages refused the signature: ask the owner before following again.",
  wrong_site: "pages follow: this site does not answer as a Pages follow address: ask the owner before following again."
};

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
  const signal = deps.stop();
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
    const outcome = await runFollow({
      signal,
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
        deps.out("It ends by itself after 10 minutes if the key is not accepted.");
      },
      ...(args.once ? {
        onNotice: (notice: FollowNotice) => {
          deps.out(pagesNoticeText({ origin: args.origin, artifactId: args.artifactId, waiting: notice.waiting }));
        }
      } : {})
    });
    (outcome.code === 0 ? deps.out : deps.err)(FOLLOW_END_MESSAGES[outcome.reason]);
    return outcome.code;
  } catch {
    deps.err("internal-error");
    return 1;
  }
}
