import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  doGet,
  flushUrlFetchCount_,
  meteredUrlFetch_,
  meteredUrlFetchAll_,
  recordUrlFetch_,
} from "../src/Code.js";
// In Apps Script aggregate.js / auth.js and Code.js share one global
// scope; in Node, expose the helpers Code.js expects as globals.
import {
  SECTIONS,
  buildResponse,
  getCachedOrBuild,
  tokenMatches,
  tokyoDate,
  tokyoIso,
  weatherFromRss,
  assetFromRss,
} from "../src/aggregate.js";

globalThis.tokenMatches = tokenMatches;
globalThis.SECTIONS = SECTIONS;
globalThis.buildResponse = buildResponse;
globalThis.getCachedOrBuild = getCachedOrBuild;
globalThis.tokyoDate = tokyoDate;
globalThis.tokyoIso = tokyoIso;
globalThis.weatherFromRss = weatherFromRss;
globalThis.assetFromRss = assetFromRss;

// Dummy values only.
let store;
let getProperty;
let setProperty;

beforeEach(() => {
  vi.useFakeTimers();
  // 2026-12-22 05:00 JST = 2026-12-21 12:00 PST (Pacific date differs).
  vi.setSystemTime(new Date("2026-12-22T05:00:00+09:00"));
  store = { STATUSBOARD_TOKEN: "test-token" };
  getProperty = vi.fn((k) => (k in store ? store[k] : null));
  setProperty = vi.fn((k, v) => { store[k] = v; });
  globalThis.PropertiesService = {
    getScriptProperties: () => ({
      getProperty,
      setProperty,
      getProperties: () => ({ ...store }),
      deleteProperty: (k) => { delete store[k]; },
    }),
  };
  flushUrlFetchCount_(); // clear any pending left by a previous test
  delete globalThis.Utilities; // exercise the Intl fallback
  globalThis.UrlFetchApp = {
    fetch: vi.fn(() => ({
      getResponseCode: () => 200,
      getContentText: () => "{}",
    })),
    fetchAll: vi.fn((reqs) =>
      reqs.map(() => ({
        getResponseCode: () => 200,
        getContentText: () => "{}",
      }))
    ),
  };
  globalThis.ContentService = {
    MimeType: { JSON: "application/json" },
    createTextOutput: vi.fn((content) => ({
      content,
      setMimeType() { return this; },
    })),
  };
  globalThis.CacheService = {
    getScriptCache: () => ({ get: () => null, put: () => {} }),
  };
  globalThis.LockService = {
    getScriptLock: () => ({ waitLock: () => {}, releaseLock: () => {} }),
  };
});

afterEach(() => {
  flushUrlFetchCount_();
  vi.useRealTimers();
});

describe("UrlFetch meter (pending/flush)", () => {
  it("keeps counts in memory until flush, then writes the Pacific-date key", () => {
    meteredUrlFetch_("https://example.com/", { muteHttpExceptions: true });
    meteredUrlFetch_("https://example.com/");
    expect(store["urlfetch_count_2026-12-21"]).toBeUndefined();
    flushUrlFetchCount_();
    expect(store["urlfetch_count_2026-12-21"]).toBe("2");
    expect(globalThis.UrlFetchApp.fetch).toHaveBeenCalledTimes(2);
    // One flush = one getProperty + one setProperty for the day key.
    const dayKey = "urlfetch_count_2026-12-21";
    expect(getProperty.mock.calls.filter(([k]) => k === dayKey)).toHaveLength(1);
    expect(setProperty.mock.calls.filter(([k]) => k === dayKey)).toHaveLength(1);
    // A second flush with nothing pending is a no-op.
    flushUrlFetchCount_();
    expect(setProperty.mock.calls.filter(([k]) => k === dayKey)).toHaveLength(1);
  });

  it("counts fetchAll by the number of requests", () => {
    meteredUrlFetchAll_([
      { url: "https://a.example/" },
      { url: "https://b.example/" },
      { url: "https://c.example/" },
    ]);
    expect(store["urlfetch_count_2026-12-21"]).toBeUndefined();
    flushUrlFetchCount_();
    expect(store["urlfetch_count_2026-12-21"]).toBe("3");
  });

  it("flushes automatically when pending reaches 50", () => {
    recordUrlFetch_(49);
    expect(store["urlfetch_count_2026-12-21"]).toBeUndefined();
    meteredUrlFetch_("https://example.com/");
    expect(store["urlfetch_count_2026-12-21"]).toBe("50");
  });

  it("flushes on a fetch at least 10 seconds after the first pending count", () => {
    meteredUrlFetch_("https://example.com/");
    vi.setSystemTime(new Date("2026-12-22T05:00:09+09:00"));
    meteredUrlFetch_("https://example.com/");
    expect(store["urlfetch_count_2026-12-21"]).toBeUndefined();
    vi.setSystemTime(new Date("2026-12-22T05:00:10+09:00"));
    meteredUrlFetch_("https://example.com/");
    expect(store["urlfetch_count_2026-12-21"]).toBe("3");
  });

  it("prunes keys older than the last 14 days on flush", () => {
    store["urlfetch_count_2026-12-07"] = "5";
    store["urlfetch_count_2026-12-08"] = "6";
    recordUrlFetch_(1);
    flushUrlFetchCount_();
    expect(store["urlfetch_count_2026-12-07"]).toBeUndefined();
    expect(store["urlfetch_count_2026-12-08"]).toBe("6");
    expect(store["urlfetch_count_2026-12-21"]).toBe("1");
  });

  it("never blocks the real request when metering fails", () => {
    globalThis.PropertiesService = {
      getScriptProperties: () => { throw new Error("props down"); },
    };
    expect(() =>
      meteredUrlFetchAll_([{ url: "https://a.example/" }])
    ).not.toThrow();
    expect(globalThis.UrlFetchApp.fetchAll).toHaveBeenCalledTimes(1);
    expect(() => flushUrlFetchCount_()).not.toThrow();
  });

  it("serves action=urlfetch_stats behind the STATUSBOARD_TOKEN check, flushing first", () => {
    store["urlfetch_count_2026-12-20"] = "4";
    recordUrlFetch_(3); // pending, not yet in properties
    const ok = doGet({
      parameter: { action: "urlfetch_stats", token: "test-token" },
    });
    expect(JSON.parse(ok.content)).toEqual({
      ok: true,
      counts: { "2026-12-20": 4, "2026-12-21": 3 },
    });
    const ng = doGet({
      parameter: { action: "urlfetch_stats", token: "wrong" },
    });
    expect(JSON.parse(ng.content)).toEqual({ ok: false });
    const noToken = doGet({ parameter: { action: "urlfetch_stats" } });
    expect(JSON.parse(noToken.content)).toEqual({ ok: false });
  });

  it("flushes pending at doGet exit (aggregate fetchAll path)", () => {
    store["TASKS_GAS_URL"] = "https://example.com/exec";
    const res = doGet({ parameter: { token: "test-token" } });
    expect(JSON.parse(res.content).ok).toBe(true);
    expect(globalThis.UrlFetchApp.fetchAll).toHaveBeenCalledTimes(1);
    expect(store["urlfetch_count_2026-12-21"]).toBe("1");
  });

  it("counts the smartboard tokeninfo fetch on exchange_session", () => {
    // Stub auth.js: exchangeSession runs the real verifyIdToken from
    // Code.js, which fetches the tokeninfo endpoint once.
    globalThis.createSmartboardAuth = (config) => ({
      exchangeSession: (idToken) => {
        config.verifyIdToken(idToken);
        return { ok: true };
      },
      deliverToken: () => ({ ok: true }),
    });
    globalThis.smartboardCheckIdTokenPayload = () => ({});
    globalThis.Utilities = {
      computeDigest: () => [0],
      DigestAlgorithm: { SHA_256: "SHA_256" },
      getUuid: () => "00000000-0000-0000-0000-000000000000",
    };
    const res = doGet({
      parameter: { action: "exchange_session", id_token: "dummy-id-token" },
    });
    expect(JSON.parse(res.content)).toEqual({ ok: true });
    expect(globalThis.UrlFetchApp.fetch).toHaveBeenCalledTimes(1);
    // Flushed by the doGet finally, under the Pacific date.
    expect(store["urlfetch_count_2026-12-21"]).toBe("1");

    // Without an id_token, verifyIdToken throws before fetching:
    // nothing is counted.
    globalThis.createSmartboardAuth = (config) => ({
      exchangeSession: (idToken) => {
        try {
          config.verifyIdToken(idToken);
        } catch (err) {
          return { ok: false };
        }
        return { ok: true };
      },
      deliverToken: () => ({ ok: true }),
    });
    doGet({ parameter: { action: "exchange_session" } });
    expect(globalThis.UrlFetchApp.fetch).toHaveBeenCalledTimes(1);
    expect(store["urlfetch_count_2026-12-21"]).toBe("1");

    // Other smartboard actions do not fetch and are not counted.
    doGet({ parameter: { action: "smartboard_token" } });
    expect(store["urlfetch_count_2026-12-21"]).toBe("1");
  });
});
