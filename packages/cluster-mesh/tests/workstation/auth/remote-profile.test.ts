// Remote V6 increment 01 Profile (design §2 Profile, §4 row 01).
// RED: stale or forged pins are refused. GREEN: unrelated trusted hosts work.
// Fictitious hosts and keys only.
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";

import { verifyRemoteProfile, type RemoteClientProfile, type RemoteProfileTrust } from "../../../src/workstation/enrolment-client/remote-profile.js";

const NOW = Date.parse("2026-12-19T12:00:00.000Z");

function profile(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    profile: "enterprise",
    clusterId: "acme-cluster-1",
    meshId: "mesh-acme",
    tenantId: "tenant-acme",
    publicOrigin: "https://remote.acme.example:8443",
    issuer: "https://id.acme.example/realms/main",
    trunkUrl: "wss://remote.acme.example:8443/trunk/v1",
    revision: 3,
    expiresAt: "2027-01-19T00:00:00.000Z",
    subjectClaim: "sub",
    oauthClientId: "h2a-remote",
    audience: "https://remote.acme.example:8443",
    scopes: ["openid", "offline_access", "remote:enrol"],
    ...overrides,
  };
}
const text = (value: unknown): Buffer => Buffer.from(JSON.stringify(value));
const pinned = (bytes: Uint8Array | string): RemoteProfileTrust => ({ kind: "pinned", sha256: createHash("sha256").update(bytes).digest("hex") });

const keys = generateKeyPairSync("ed25519");
const rawPublicKey = (keys.publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("base64");
const signed = (bytes: Uint8Array): RemoteProfileTrust => ({
  kind: "signed", publicKey: rawPublicKey, signature: sign(null, Buffer.from(bytes), keys.privateKey).toString("base64"),
});

function refuses(bytes: Uint8Array, trust: RemoteProfileTrust, previous?: RemoteClientProfile, reason: RegExp = /profile refused/u,
  now = NOW): void {
  expect(() => verifyRemoteProfile(bytes, trust, { now, previous })).toThrow(reason);
}

describe("verifyRemoteProfile — stale or forged pins (RED)", () => {
  it("refuses a profile whose bytes do not match the independent pin", () => {
    const bytes = text(profile());
    refuses(bytes, pinned(text(profile({ revision: 4 }))), undefined, /neither pinned nor signed/u);
    refuses(bytes, { kind: "pinned", sha256: "zz" }, undefined, /neither pinned nor signed/u);
  });

  it("refuses a forged signature, a foreign key and a malformed key", () => {
    const bytes = text(profile());
    const other = generateKeyPairSync("ed25519");
    const forged = { ...signed(bytes), signature: sign(null, Buffer.from(bytes), other.privateKey).toString("base64") };
    for (const [input, trust] of [[bytes, forged], [text(profile({ revision: 9 })), signed(bytes)],
      [bytes, { ...signed(bytes), publicKey: "AAAA" }]] as const) refuses(input, trust, undefined, /neither pinned nor signed/u);
  });

  it("refuses a WSS pin that drifts from the public origin host, port or path", () => {
    for (const trunkUrl of [
      "wss://remote.acme.example/trunk/v1",
      "wss://evil.example:8443/trunk/v1",
      "wss://remote.acme.example:8443/trunk/v2",
      "ws://remote.acme.example:8443/trunk/v1",
      "wss://remote.acme.example:8443/trunk/v1?x=1",
    ]) {
      const bytes = text(profile({ trunkUrl }));
      refuses(bytes, pinned(bytes), undefined, /WSS pin drifts/u);
    }
  });

  it("refuses an expired profile and a revision older than the accepted one", () => {
    const expired = text(profile({ expiresAt: "2026-12-19T12:00:00.000Z" }));
    refuses(expired, pinned(expired), undefined, /expired/u);
    const current = verifyRemoteProfile(text(profile()), pinned(text(profile())), { now: NOW });
    const older = text(profile({ revision: 2 }));
    refuses(older, pinned(older), current, /older than the accepted/u);
  });

  it("never retargets: identity drift from the accepted profile is refused", () => {
    const current = verifyRemoteProfile(text(profile()), pinned(text(profile())), { now: NOW });
    for (const drift of [
      { clusterId: "acme-cluster-2" }, { meshId: "mesh-other" }, { tenantId: "tenant-other" }, { profile: "production" },
      { publicOrigin: "https://other.example", trunkUrl: "wss://other.example/trunk/v1", audience: "https://other.example" },
      { issuer: "https://id.other.example" },
      // Binding-relevant: a newer revision may not remap the account, the OAuth client or the audience.
      { subjectClaim: "employeeId" }, { oauthClientId: "h2a-remote-2" }, { audience: "https://remote.acme.example:8443/api" },
    ]) {
      const bytes = text(profile({ revision: 4, ...drift }));
      refuses(bytes, pinned(bytes), current, /identity or binding differs/u);
    }
  });

  it("refuses a same-revision profile with changed content but accepts an identical replay", () => {
    const current = verifyRemoteProfile(text(profile()), pinned(text(profile())), { now: NOW });
    const changed = text(profile({ scopes: ["openid"] }));
    refuses(changed, pinned(changed), current, /older than the accepted/u);
    expect(verifyRemoteProfile(text(profile()), pinned(text(profile())), { now: NOW, previous: current }).revision).toBe(3);
  });

  it("authenticates the original bytes, never decoded and re-encoded text", () => {
    const compact = text(profile());
    const pretty = Buffer.from(JSON.stringify(profile(), null, 2));
    refuses(pretty, pinned(compact), undefined, /neither pinned nor signed/u);
    refuses(pretty, signed(compact), undefined, /neither pinned nor signed/u);
    expect(verifyRemoteProfile(pretty, pinned(pretty), { now: NOW }).revision).toBe(3);
    // A lone 0xff decodes to U+FFFD: a pin over the lossy re-encoding must not authenticate the original bytes.
    const raw = Buffer.from(JSON.stringify(profile({ oauthClientId: "h2a-remote" })).replace("h2a-remote\"", "h2a-remote\u00ff\""), "latin1");
    refuses(raw, pinned(Buffer.from(raw.toString("utf8"))), undefined, /neither pinned nor signed/u);
    refuses(raw, signed(Buffer.from(raw.toString("utf8"))), undefined, /neither pinned nor signed/u);
    refuses(raw, signed(raw), undefined, /not JSON/u);
    refuses(raw, pinned(raw), undefined, /not JSON/u);
    const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), compact]);
    refuses(bom, pinned(bom), undefined, /not JSON/u);
    expect(() => verifyRemoteProfile(compact.toString() as unknown as Uint8Array, pinned(compact), { now: NOW }))
      .toThrow(/bytes are required/u);
  });

  it("verifies one private snapshot taken at entry, even if a shared caller buffer changes during the call", () => {
    const good = text(profile());
    const evil = text(profile({ clusterId: "evil-cluster-9" }));
    expect(evil.length).toBe(good.length);
    // The trust getter stands in for a concurrent writer on a SharedArrayBuffer-backed view.
    const racing = (from: Buffer, to: Buffer, trust: RemoteProfileTrust): [Uint8Array, RemoteProfileTrust] => {
      const view = new Uint8Array(new SharedArrayBuffer(from.length));
      view.set(from);
      return [view, { ...trust, get kind() { view.set(to); return trust.kind; } } as RemoteProfileTrust];
    };
    for (const trust of [pinned(good), signed(good)]) {
      expect(verifyRemoteProfile(...racing(good, evil, trust), { now: NOW }).clusterId).toBe("acme-cluster-1");
      refuses(...racing(evil, good, trust), undefined, /neither pinned nor signed/u);
    }
  });

  it("rejects an unsupported trust kind and an invalid clock with the fixed configuration error", () => {
    const bytes = text(profile());
    refuses(bytes, { ...signed(bytes), kind: "sigstore" } as unknown as RemoteProfileTrust, undefined, /unsupported trust kind/u);
    for (const now of [Number.NaN, Number.POSITIVE_INFINITY, "now" as unknown as number]) {
      const expired = text(profile({ expiresAt: "2026-12-19T12:00:00.000Z" }));
      refuses(expired, pinned(expired), undefined, /invalid clock/u, now);
    }
  });

  it("matches the site rules for mesh, tenant, issuer and preprod detection", () => {
    for (const bad of [
      { meshId: "mesh:acme" }, { tenantId: "tenant:acme" }, { meshId: "m".repeat(129) }, { clusterId: "acme:1" },
      { issuer: "https://id.acme.example/realms/main?" }, { issuer: "https://id.acme.example/realms/main#" },
      { issuer: "https://ID.acme.example/realms/main" },
    ]) {
      const bytes = text(profile(bad));
      refuses(bytes, pinned(bytes), undefined, /malformed field/u);
    }
    for (const ok of [
      { meshId: "preproduction-services" }, { meshId: "m".repeat(128) }, { tenantId: "tenant.acme_2" },
      { issuer: "https://login.preprodigy.example" },
    ]) {
      const bytes = text(profile({ profile: "production", ...ok }));
      expect(verifyRemoteProfile(bytes, pinned(bytes), { now: NOW }).profile).toBe("production");
    }
  });

  it("requires qualification when the mesh, Remote host or issuer carries a preprod marker", () => {
    for (const marker of [
      { meshId: "mesh-preprod" },
      { publicOrigin: "https://preprod.remote.example", trunkUrl: "wss://preprod.remote.example/trunk/v1" },
      { issuer: "https://preprod.id.example" }, { meshId: "acme_PREPROD" },
    ]) {
      const production = text(profile({ profile: "production", ...marker }));
      refuses(production, pinned(production), undefined, /qualification profile/u);
      const qualification = text(profile({ profile: "qualification", ...marker }));
      expect(verifyRemoteProfile(qualification, pinned(qualification), { now: NOW }).profile).toBe("qualification");
    }
  });

  it("refuses malformed fields, unknown keys and non-bare origins", () => {
    for (const bad of [
      { profile: "preprod" }, { version: 2 }, { revision: -1 }, { revision: 1.5 }, { expiresAt: "tomorrow" },
      { publicOrigin: "https://remote.acme.example:8443/" }, { publicOrigin: "http://remote.acme.example:8443" },
      { issuer: "http://id.acme.example" }, { scopes: [] }, { scopes: ["a b"] }, { oauthClientId: "" },
      { subjectClaim: "" }, { audience: "not a url" }, { extra: true }, { tenantId: 7 },
    ]) {
      const bytes = text(profile(bad));
      refuses(bytes, pinned(bytes));
    }
    refuses(Buffer.from("not json"), pinned("not json"), undefined, /not JSON/u);
  });
});

describe("verifyRemoteProfile — unrelated trusted hosts work (GREEN)", () => {
  it("accepts a company cluster on an unrelated host through an independent pin", () => {
    const bytes = text(profile());
    const accepted = verifyRemoteProfile(bytes, pinned(bytes), { now: NOW });
    expect(accepted).toMatchObject({ clusterId: "acme-cluster-1", trunkUrl: "wss://remote.acme.example:8443/trunk/v1" });
  });

  it("accepts a signed profile on another unrelated host with the default port", () => {
    const bytes = text(profile({
      profile: "production", publicOrigin: "https://remote.globex.example", trunkUrl: "wss://remote.globex.example/trunk/v1",
      issuer: "https://login.globex.example", audience: "https://remote.globex.example",
    }));
    expect(verifyRemoteProfile(bytes, signed(bytes), { now: NOW }).publicOrigin).toBe("https://remote.globex.example");
  });

  it("accepts any printable ASCII OAuth client ID (source-gap P: site format open)", () => {
    const bytes = text(profile({ oauthClientId: "h2a/remote+cli@acme" }));
    expect(verifyRemoteProfile(bytes, pinned(bytes), { now: NOW }).oauthClientId).toBe("h2a/remote+cli@acme");
  });

  it("accepts a newer revision of the same accepted profile", () => {
    const current = verifyRemoteProfile(text(profile()), pinned(text(profile())), { now: NOW });
    const next = text(profile({ revision: 4, scopes: ["openid"] }));
    expect(verifyRemoteProfile(next, pinned(next), { now: NOW, previous: current }).revision).toBe(4);
  });
});
