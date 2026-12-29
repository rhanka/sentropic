import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { createPublicKey } from "node:crypto";
import { isAbsolute } from "node:path";
import { identityKeyPaths } from "../local/h2a/runtime/identity/live.js";
import { inboxDir, localStorePaths } from "../local/h2a/runtime/local-files/paths.js";
import { createLocalStore, type LocalStore } from "../local/h2a/runtime/local-files/store.js";
import { canonicalCentralRoot } from "../local/h2a/runtime/mcp-central-policy.js";
import { readWriterGate, writerDirectory } from "../local/h2a/runtime/handover/mutation.js";
import { prepareMessage, type H2ASendSigner } from "../local/h2a/runtime/send.js";
import { pagesNoticeText } from "./notice.js";
import { followPublicKey } from "./question.js";

/** A start check refused; `code` is a fixed word, safe to print. It never carries the key. */
export class FollowStartError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "FollowStartError";
  }
}

export interface FollowStart {
  readonly root: string;
  readonly signer: H2ASendSigner;
  readonly publicKey: string;
}

type FollowEnv = { readonly H2A_ROOT?: string; readonly HOME?: string };

/**
 * Every check a real message needs, before anything is printed: folder, instance,
 * readable private key, active public half, a dry-run preparation of the real
 * send, and a writable inbox. The store is opened without initialization, so a
 * wrong folder is refused and never filled. Nothing is written.
 */
export function checkFollowStart(input: {
  readonly env: FollowEnv;
  readonly instance: string;
  readonly origin: string;
  readonly artifactId: string;
  readonly root?: string;
}): FollowStart {
  let root: string;
  if (input.root !== undefined) {
    if (!isAbsolute(input.root)) throw new FollowStartError("follow-root-relative");
    root = input.root;
  } else {
    if (input.env.H2A_ROOT && !isAbsolute(input.env.H2A_ROOT)) throw new FollowStartError("follow-root-relative");
    root = canonicalCentralRoot(input.env as unknown as NodeJS.ProcessEnv);
  }
  const paths = localStorePaths(root);
  if (!existsSync(paths.instances)) throw new FollowStartError("follow-store-missing");
  let store: LocalStore;
  try {
    store = createLocalStore({ root, initialize: false, disableConsentHistoryMaintenance: true });
  } catch { throw new FollowStartError("follow-store-unreadable"); }
  try {
    const directory = writerDirectory(root);
    if (existsSync(directory) && readWriterGate(directory) !== "OPEN") {
      throw new FollowStartError("follow-writer-closed");
    }
  } catch (error) {
    if (error instanceof FollowStartError) throw error;
    throw new FollowStartError("follow-writer-closed");
  }
  if (!store.findInstance(input.instance)) throw new FollowStartError("follow-instance-unknown");
  let privateKeyPem: string;
  try {
    privateKeyPem = readFileSync(identityKeyPaths(root, input.instance).privateKeyPath, "utf8");
  } catch { throw new FollowStartError("follow-key-unreadable"); }
  let publicKey: string;
  try {
    publicKey = followPublicKey(privateKeyPem);
  } catch { throw new FollowStartError("follow-key-unreadable"); }
  const active = store.listInstanceKeys(input.instance).some((pem) => {
    try { return createPublicKey(pem).export({ format: "jwk" }).x === publicKey; } catch { return false; }
  });
  if (!active) throw new FollowStartError("follow-key-not-active");
  try {
    prepareMessage({
      store, to: input.instance, exact: true,
      signer: { instance: input.instance, privateKeyPem },
      message: pagesNoticeText({ origin: input.origin, artifactId: input.artifactId, waiting: 1 }),
      randomId: () => "pages:follow:probe"
    });
  } catch { throw new FollowStartError("follow-send-unready"); }
  const inbox = inboxDir(paths, input.instance);
  const folder = existsSync(inbox) ? inbox : paths.inbox;
  try {
    if (!statSync(folder).isDirectory()) throw new Error("not a directory");
    accessSync(folder, constants.W_OK);
  } catch { throw new FollowStartError("follow-inbox-unwritable"); }
  return { root, signer: { instance: input.instance, privateKeyPem }, publicKey };
}
