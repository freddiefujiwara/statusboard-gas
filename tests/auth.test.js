import { describe, expect, it } from "vitest";
import {
  SMARTBOARD_SESSION_KEYS,
  SMARTBOARD_TTL_SECONDS,
  createSmartboardAuth,
  smartboardCheckIdTokenPayload,
  smartboardParseSessions,
} from "../src/auth.js";

// All fixture values are dummy data.
function makeAuth(overrides = {}) {
  const store = new Map(Object.entries(overrides.store || {}));
  let counter = 0;
  const auth = createSmartboardAuth({
    store: {
      get: (key) => (store.has(key) ? store.get(key) : null),
      set: (key, value) => store.set(key, value),
    },
    hash: (token) => `hash:${token}`,
    newToken: () => `dummy-token-${++counter}`,
    now: () => overrides.now || new Date("2030-01-02T03:04:05Z"),
    statusboardToken: () =>
      "statusboardToken" in overrides ? overrides.statusboardToken : "dummy-statusboard-token",
    verifyIdToken: overrides.verifyIdToken || ((idToken) => {
      if (idToken !== "dummy-id-token") throw new Error("bad token");
      return "owner@example.com";
    }),
  });
  return { auth, store };
}

describe("smartboardParseSessions", () => {
  it("returns [] for missing, empty, broken, or non-array values", () => {
    expect(smartboardParseSessions(null)).toEqual([]);
    expect(smartboardParseSessions("")).toEqual([]);
    expect(smartboardParseSessions("not json")).toEqual([]);
    expect(smartboardParseSessions("{}")).toEqual([]);
  });

  it("keeps only well-formed rows and normalizes optional fields", () => {
    const raw = JSON.stringify([
      { hash: "a", expires_at: "2030-02-01T00:00:00Z" },
      { hash: "", expires_at: "2030-02-01T00:00:00Z" },
      { hash: "b" },
      "nope",
      null,
      { hash: "c", issued_at: 1, expires_at: "2030-02-01T00:00:00Z", revoked_at: 2 },
    ]);
    expect(smartboardParseSessions(raw)).toEqual([
      { hash: "a", issued_at: "", expires_at: "2030-02-01T00:00:00Z", revoked_at: "" },
      { hash: "c", issued_at: "", expires_at: "2030-02-01T00:00:00Z", revoked_at: "" },
    ]);
  });
});

describe("exchangeSession", () => {
  it("issues a 30-day owner session after a verified sign-in", () => {
    const { auth, store } = makeAuth();
    const result = auth.exchangeSession("dummy-id-token");
    expect(result.session_token).toBe("dummy-token-1");
    expect(result.ttl_seconds).toBe(SMARTBOARD_TTL_SECONDS);
    expect(result.expires_at).toBe("2030-02-01T03:04:05.000Z");
    // Only the hash is stored, never the raw token.
    const saved = store.get(SMARTBOARD_SESSION_KEYS.owner);
    expect(saved).toContain("hash:dummy-token-1");
    expect(saved).not.toContain('"dummy-token-1"');
    expect(auth.validateOwner("dummy-token-1")).toBe(true);
  });

  it("rejects an unverified sign-in and stores nothing", () => {
    const { auth, store } = makeAuth();
    expect(auth.exchangeSession("wrong")).toEqual({ status: 401, error: "unauthorized" });
    expect(store.has(SMARTBOARD_SESSION_KEYS.owner)).toBe(false);
  });

  it("lets owner sessions coexist across devices", () => {
    const { auth } = makeAuth();
    const first = auth.exchangeSession("dummy-id-token").session_token;
    const second = auth.exchangeSession("dummy-id-token").session_token;
    expect(auth.validateOwner(first)).toBe(true);
    expect(auth.validateOwner(second)).toBe(true);
  });
});

describe("magic link (share) sessions", () => {
  it("issues, validates, and reissuing revokes the previous link", () => {
    const { auth } = makeAuth();
    const owner = auth.exchangeSession("dummy-id-token").session_token;
    const first = auth.manageShare("issue_share", owner);
    expect(first.share_token).toBe("dummy-token-2");
    expect(first.ttl_seconds).toBe(SMARTBOARD_TTL_SECONDS);
    expect(auth.validateShare(first.share_token)).toBe(true);
    const second = auth.manageShare("issue_share", owner);
    expect(auth.validateShare(first.share_token)).toBe(false);
    expect(auth.validateShare(second.share_token)).toBe(true);
  });

  it("revoke_share invalidates the link", () => {
    const { auth } = makeAuth();
    const owner = auth.exchangeSession("dummy-id-token").session_token;
    const link = auth.manageShare("issue_share", owner).share_token;
    expect(auth.manageShare("revoke_share", owner)).toEqual({ revoked: true });
    expect(auth.validateShare(link)).toBe(false);
  });

  it("link management requires an owner session", () => {
    const { auth } = makeAuth();
    expect(auth.manageShare("issue_share", "dummy-token-9"))
      .toEqual({ status: 401, error: "unauthorized" });
    expect(auth.manageShare("revoke_share", ""))
      .toEqual({ status: 401, error: "unauthorized" });
  });
});

describe("revokeSession", () => {
  it("revokes only the presented owner session", () => {
    const { auth } = makeAuth();
    const first = auth.exchangeSession("dummy-id-token").session_token;
    const second = auth.exchangeSession("dummy-id-token").session_token;
    expect(auth.revokeSession(first)).toEqual({ revoked: true });
    expect(auth.validateOwner(first)).toBe(false);
    expect(auth.validateOwner(second)).toBe(true);
  });

  it("is a no-op for empty or unknown tokens", () => {
    const { auth } = makeAuth();
    expect(auth.revokeSession("")).toEqual({ revoked: true });
    expect(auth.revokeSession("dummy-token-9")).toEqual({ revoked: true });
  });
});

describe("deliverToken", () => {
  it("delivers the token to a live owner or magic-link session", () => {
    const { auth } = makeAuth();
    const owner = auth.exchangeSession("dummy-id-token").session_token;
    const link = auth.manageShare("issue_share", owner).share_token;
    expect(auth.deliverToken(owner, ""))
      .toEqual({ statusboard_token: "dummy-statusboard-token" });
    expect(auth.deliverToken("", link))
      .toEqual({ statusboard_token: "dummy-statusboard-token" });
  });

  it("delivers nothing without a live session", () => {
    const { auth } = makeAuth();
    expect(auth.deliverToken("", "")).toEqual({ status: 401, error: "unauthorized" });
    expect(auth.deliverToken("dummy-token-9", "dummy-token-8"))
      .toEqual({ status: 401, error: "unauthorized" });
  });

  it("fails closed when the token property is unset", () => {
    const { auth } = makeAuth({ statusboardToken: null });
    const owner = auth.exchangeSession("dummy-id-token").session_token;
    expect(auth.deliverToken(owner, "")).toEqual({ status: 401, error: "unauthorized" });
    const empty = makeAuth({ statusboardToken: "" });
    const owner2 = empty.auth.exchangeSession("dummy-id-token").session_token;
    expect(empty.auth.deliverToken(owner2, ""))
      .toEqual({ status: 401, error: "unauthorized" });
  });

  it("expired sessions no longer authenticate and are pruned on issue", () => {
    const store = {
      [SMARTBOARD_SESSION_KEYS.owner]: JSON.stringify([
        { hash: "hash:old", issued_at: "", expires_at: "2029-01-01T00:00:00Z", revoked_at: "" },
        { hash: "hash:revoked", issued_at: "", expires_at: "2031-01-01T00:00:00Z", revoked_at: "2030-01-01T00:00:00Z" },
      ]),
    };
    const { auth, store: saved } = makeAuth({ store });
    expect(auth.validateOwner("old")).toBe(false);
    expect(auth.validateOwner("revoked")).toBe(false);
    expect(auth.validateOwner("")).toBe(false);
    expect(auth.validateOwner(null)).toBe(false);
    auth.exchangeSession("dummy-id-token");
    const rows = JSON.parse(saved.get(SMARTBOARD_SESSION_KEYS.owner));
    expect(rows).toHaveLength(1);
    expect(rows[0].hash).toBe("hash:dummy-token-1");
  });
});

describe("smartboardCheckIdTokenPayload", () => {
  const now = Math.floor(Date.parse("2030-01-02T03:04:05Z") / 1000);
  const good = {
    iss: "https://accounts.google.com",
    aud: "dummy-client-id",
    exp: now + 3600,
    email_verified: "true",
    email: "Owner@Example.com",
  };

  it("accepts a valid payload for an allowed email", () => {
    expect(smartboardCheckIdTokenPayload(good, "dummy-client-id", ["owner@example.com"], now))
      .toBe("owner@example.com");
    expect(smartboardCheckIdTokenPayload(
      { ...good, iss: "accounts.google.com", email_verified: true },
      "dummy-client-id", [" Owner@Example.com ", ""], now
    )).toBe("owner@example.com");
  });

  it("rejects every invalid shape", () => {
    const check = (payload, clientId = "dummy-client-id", allowed = ["owner@example.com"]) =>
      () => smartboardCheckIdTokenPayload(payload, clientId, allowed, now);
    expect(check(null)).toThrow();
    expect(check(good, "")).toThrow();
    expect(check({ ...good, iss: "evil.example" })).toThrow();
    expect(check({ ...good, aud: "other" })).toThrow();
    expect(check({ ...good, exp: now })).toThrow();
    expect(check({ ...good, exp: "soon" })).toThrow();
    expect(check({ ...good, exp: undefined })).toThrow();
    expect(check({ ...good, email_verified: false })).toThrow();
    expect(check({ ...good, email: "" })).toThrow();
    expect(check({ ...good, email: 42 })).toThrow();
    expect(check(good, "dummy-client-id", ["someone@example.com"])).toThrow();
    expect(check(good, "dummy-client-id", null)).toThrow();
  });
});
