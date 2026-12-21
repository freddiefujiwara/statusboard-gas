import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  doGet,
  meteredUrlFetch_,
  meteredUrlFetchAll_,
  recordUrlFetch_,
} from "../src/Code.js";
// In Apps Script aggregate.js and Code.js share one global scope;
// in Node, expose the helper Code.js expects as a global.
import { tokenMatches } from "../src/aggregate.js";

globalThis.tokenMatches = tokenMatches;

// Dummy values only.
let store;

beforeEach(() => {
  vi.useFakeTimers();
  // 2026-12-22 05:00 JST = 2026-12-21 12:00 PST (Pacific date differs).
  vi.setSystemTime(new Date("2026-12-22T05:00:00+09:00"));
  store = { STATUSBOARD_TOKEN: "test-token" };
  globalThis.PropertiesService = {
    getScriptProperties: () => ({
      getProperty: (k) => (k in store ? store[k] : null),
      setProperty: (k, v) => { store[k] = v; },
      getProperties: () => ({ ...store }),
      deleteProperty: (k) => { delete store[k]; },
    }),
  };
  delete globalThis.Utilities; // exercise the Intl fallback
  globalThis.UrlFetchApp = {
    fetch: vi.fn(() => ({ getResponseCode: () => 200, getContentText: () => "{}" })),
    fetchAll: vi.fn((reqs) => reqs.map(() => ({}))),
  };
  globalThis.ContentService = {
    MimeType: { JSON: "application/json" },
    createTextOutput: vi.fn((content) => ({
      content,
      setMimeType() { return this; },
    })),
  };
});

afterEach(() => {
  vi.useRealTimers();
});

describe("UrlFetch meter", () => {
  it("counts fetch under the Pacific-time date key", () => {
    meteredUrlFetch_("https://example.com/", { muteHttpExceptions: true });
    meteredUrlFetch_("https://example.com/");
    expect(store["urlfetch_count_2026-12-21"]).toBe("2");
    expect(globalThis.UrlFetchApp.fetch).toHaveBeenCalledTimes(2);
  });

  it("counts fetchAll by the number of requests", () => {
    meteredUrlFetchAll_([
      { url: "https://a.example/" },
      { url: "https://b.example/" },
      { url: "https://c.example/" },
    ]);
    expect(store["urlfetch_count_2026-12-21"]).toBe("3");
  });

  it("prunes keys older than the last 14 days", () => {
    store["urlfetch_count_2026-12-07"] = "5";
    store["urlfetch_count_2026-12-08"] = "6";
    recordUrlFetch_(1);
    expect(store["urlfetch_count_2026-12-07"]).toBeUndefined();
    expect(store["urlfetch_count_2026-12-08"]).toBe("6");
  });

  it("never blocks the real request when metering fails", () => {
    globalThis.PropertiesService = {
      getScriptProperties: () => { throw new Error("props down"); },
    };
    expect(() => meteredUrlFetchAll_([{ url: "https://a.example/" }])).not.toThrow();
    expect(globalThis.UrlFetchApp.fetchAll).toHaveBeenCalledTimes(1);
  });

  it("serves action=urlfetch_stats behind the STATUSBOARD_TOKEN check", () => {
    store["urlfetch_count_2026-12-20"] = "4";
    store["urlfetch_count_2026-12-21"] = "9";
    const ok = doGet({ parameter: { action: "urlfetch_stats", token: "test-token" } });
    expect(JSON.parse(ok.content)).toEqual({
      ok: true,
      counts: { "2026-12-20": 4, "2026-12-21": 9 },
    });
    const ng = doGet({ parameter: { action: "urlfetch_stats", token: "wrong" } });
    expect(JSON.parse(ng.content)).toEqual({ ok: false });
  });
});
