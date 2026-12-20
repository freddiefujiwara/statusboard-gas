import { describe, expect, it, vi } from "vitest";
import {
  SECTIONS,
  buildResponse,
  getCachedOrBuild,
  normalizeSection,
  tokenMatches,
  tokyoDate,
  tokyoIso,
  weatherFromRss,
  assetFromRss,
} from "../src/aggregate.js";
import { SOURCE_ACTIONS } from "../src/Code.js";

// All fixture values are dummy data.
const context = { nowIso: "2030-01-02T03:04:05+09:00", today: "2030-01-02" };

describe("tokenMatches", () => {
  it("accepts the exact token", () => {
    expect(tokenMatches("dummy-token", "dummy-token")).toBe(true);
  });

  it("rejects a wrong token", () => {
    expect(tokenMatches("dummy-tokem", "dummy-token")).toBe(false);
    expect(tokenMatches("short", "dummy-token")).toBe(false);
  });

  it("fails closed when the configured token is unset or empty", () => {
    expect(tokenMatches("dummy-token", null)).toBe(false);
    expect(tokenMatches("dummy-token", "")).toBe(false);
    expect(tokenMatches(null, "dummy-token")).toBe(false);
    expect(tokenMatches(undefined, undefined)).toBe(false);
  });
});

describe("buildResponse", () => {
  it("returns every section, null when unconfigured", () => {
    const body = buildResponse({}, context);
    expect(body.ok).toBe(true);
    expect(body.generatedAt).toBe(context.nowIso);
    for (const name of SECTIONS) {
      expect(body[name]).toBeNull();
    }
  });

  it("keeps good sections when another source fails (partial failure)", () => {
    const body = buildResponse(
      {
        weather: {
          summary: "dummy summary",
          tempMax: 10,
          tempMin: 2,
          precipChance: 20,
          asOf: "2030-01-02T01:00:00+09:00",
        },
        asset: null, // fetch failed
        health: "not an object", // malformed upstream
      },
      context
    );
    expect(body.weather.tempMax).toBe(10);
    expect(body.asset).toBeNull();
    expect(body.health).toBeNull();
  });

  it("drops unexpected upstream fields", () => {
    const body = buildResponse(
      { reader: { unread: 7, snsUnread: 3, asOf: context.nowIso, secretField: "dummy" } },
      context
    );
    expect(body.reader).toEqual({
      unread: 7, snsUnread: 3, snsUnreadBySns: null, asOf: context.nowIso,
    });
  });

  it("passes reader.snsUnreadBySns through, type-checked per service", () => {
    const body = buildResponse(
      {
        reader: {
          unread: 7, snsUnread: 3,
          snsUnreadBySns: { x: 2, instagram: 1, threads: null, extra: 9 },
          asOf: context.nowIso,
        },
      },
      context
    );
    expect(body.reader.snsUnreadBySns).toEqual({ x: 2, instagram: 1, threads: null });
    const malformed = buildResponse(
      { reader: { unread: 7, snsUnread: 3, snsUnreadBySns: "nope", asOf: context.nowIso } },
      context
    );
    expect(malformed.reader.snsUnreadBySns).toBeNull();
  });

  it("passes health previous-day steps through, type-checked", () => {
    const body = buildResponse(
      {
        health: {
          sleepMinutes: 402, sleepAsOf: "2030-01-02",
          stepsPreviousDay: 12345, stepsAsOf: "2030-01-01",
          extra: "dummy",
        },
      },
      context
    );
    expect(body.health).toEqual({
      weightDeltaKg: null, weightAsOf: null,
      sleepMinutes: 402, sleepAsOf: "2030-01-02",
      stepsPreviousDay: 12345, stepsAsOf: "2030-01-01",
    });
    const malformed = buildResponse(
      { health: { stepsPreviousDay: "12345", stepsAsOf: 20300101 } },
      context
    );
    expect(malformed.health).toBeNull();
  });

  it("keeps reader.unread when snsUnread is missing or null", () => {
    const body = buildResponse(
      { reader: { unread: 7, snsUnread: null, asOf: context.nowIso } },
      context
    );
    expect(body.reader).toEqual({ unread: 7, snsUnread: null, snsUnreadBySns: null, asOf: context.nowIso });
    const onlySns = buildResponse({ reader: { snsUnread: 0 } }, context);
    expect(onlySns.reader).toEqual({ unread: null, snsUnread: 0, snsUnreadBySns: null, asOf: null });
  });
});

describe("normalizeSection", () => {
  it("counts due-today and overdue tasks by date part", () => {
    const raw = {
      tasks: [
        { due: "2030-01-02T09:00:00+09:00" },
        { due: "2030-01-02" },
        { due: "2030-01-01" },
        { due: "2030-01-03" },
        { title: "no due date" },
        "garbage",
      ],
    };
    expect(normalizeSection("tasks", raw, context)).toEqual({
      dueToday: 2,
      overdue: 1,
      asOf: context.nowIso,
    });
  });

  it("accepts a bare task array", () => {
    expect(normalizeSection("tasks", [], context)).toEqual({
      dueToday: 0,
      overdue: 0,
      asOf: context.nowIso,
    });
  });

  it("normalizes events and drops malformed entries", () => {
    const raw = {
      today: [
        { start: "2030-01-02T10:00:00+09:00", title: "予定B" },
        { start: 123 },
        null,
      ],
      tomorrow: [
        { start: "2030-01-03T08:00:00+09:00", title: "予定A" },
      ],
      upcoming: [
        { start: "2030-01-02T10:00:00+09:00", title: "予定B" },
        { start: "2030-01-03T08:00:00+09:00", title: "予定A" },
        { start: "2030-01-20T09:00:00+09:00", title: "予定C" },
        null,
      ],
      next: { start: "2030-01-02T10:00:00+09:00", title: "予定B" },
      asOf: context.nowIso,
    };
    expect(normalizeSection("events", raw, context)).toEqual({
      today: [{ start: "2030-01-02T10:00:00+09:00", title: "予定B" }],
      tomorrow: [{ start: "2030-01-03T08:00:00+09:00", title: "予定A" }],
      upcoming: [
        { start: "2030-01-02T10:00:00+09:00", title: "予定B" },
        { start: "2030-01-03T08:00:00+09:00", title: "予定A" },
        { start: "2030-01-20T09:00:00+09:00", title: "予定C" },
      ],
      next: { start: "2030-01-02T10:00:00+09:00", title: "予定B" },
      asOf: context.nowIso,
    });
  });

  it("upcoming is null until calendar-gas serves it", () => {
    expect(
      normalizeSection("events", { today: [], tomorrow: [], asOf: context.nowIso }, context),
    ).toEqual({ today: [], tomorrow: [], upcoming: null, next: null, asOf: context.nowIso });
    // upcoming alone is a valid answer too.
    expect(
      normalizeSection("events", { upcoming: [], asOf: context.nowIso }, context),
    ).toEqual({ today: [], tomorrow: [], upcoming: [], next: null, asOf: context.nowIso });
  });

  it("keeps empty today/tomorrow as a valid no-events answer", () => {
    expect(
      normalizeSection("events", { today: [], tomorrow: [], asOf: context.nowIso }, context),
    ).toEqual({ today: [], tomorrow: [], upcoming: null, next: null, asOf: context.nowIso });
    expect(normalizeSection("events", { asOf: context.nowIso }, context)).toBeNull();
  });

  it("returns null for unknown sections and empty payloads", () => {
    expect(normalizeSection("nope", {}, context)).toBeNull();
    expect(normalizeSection("weather", {}, context)).toBeNull();
    expect(normalizeSection("social", null, context)).toBeNull();
  });
});

describe("SOURCE_ACTIONS", () => {
  it("calls social-gas with statusboard_summary, not the nested sns_counts", () => {
    expect(SOURCE_ACTIONS.social).toBe("statusboard_summary");
    for (const name of SECTIONS) {
      expect(SOURCE_ACTIONS[name]).toBe(
        name === "tasks" ? "list"
        : name === "weather" ? "rss"
        : name === "asset" ? "dashboard_rss"
        : "statusboard_summary"
      );
    }
  });

  it("normalizes the flat social summary shape", () => {
    const raw = {
      ok: true,
      followers: 1000,
      followersDelta: 12,
      newComments: 2,
      reactions: 3,
      reactionsBySns: { x: 1, instagram: 1, threads: 1, extra: 9 },
      asOf: "2030-01-02T02:00:00+09:00",
    };
    expect(normalizeSection("social", raw, context)).toEqual({
      followers: 1000,
      followersDelta: 12,
      newComments: 2,
      reactions: 3,
      reactionsBySns: { x: 1, instagram: 1, threads: 1 },
      asOf: "2030-01-02T02:00:00+09:00",
    });
    // Without the split (older social-gas), it reads null.
    const noSplit = { ...raw };
    delete noSplit.reactionsBySns;
    expect(normalizeSection("social", noSplit, context).reactionsBySns)
      .toBeNull();
    // The old sns_counts shape nests the counts, so it stays null.
    expect(
      normalizeSection("social", { counts: { followers: 1000 } }, context)
    ).toBeNull();
  });
});

describe("getCachedOrBuild", () => {
  function fakeCache() {
    const store = new Map();
    return {
      store,
      get: vi.fn((key) => store.get(key) ?? null),
      put: vi.fn((key, value) => store.set(key, value)),
    };
  }

  it("builds once, then serves the cache", () => {
    const cache = fakeCache();
    const build = vi.fn(() => ({ ok: true, generatedAt: context.nowIso }));
    expect(getCachedOrBuild(cache, build)).toEqual({
      ok: true,
      generatedAt: context.nowIso,
    });
    expect(getCachedOrBuild(cache, build)).toEqual({
      ok: true,
      generatedAt: context.nowIso,
    });
    expect(build).toHaveBeenCalledTimes(1);
    expect(cache.put).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      120
    );
  });

  it("rebuilds when the cached value is corrupt", () => {
    const cache = fakeCache();
    cache.store.set("statusboard:v1", "{broken json");
    const build = vi.fn(() => ({ ok: true }));
    expect(getCachedOrBuild(cache, build)).toEqual({ ok: true });
    expect(build).toHaveBeenCalledTimes(1);
  });

  it("still returns the body when cache access throws", () => {
    const cache = {
      get: () => {
        throw new Error("dummy cache failure");
      },
      put: () => {
        throw new Error("dummy cache failure");
      },
    };
    expect(getCachedOrBuild(cache, () => ({ ok: true }))).toEqual({ ok: true });
  });
});

describe("tokyo time helpers", () => {
  it("formats Asia/Tokyo ISO 8601 with offset", () => {
    const date = new Date("2030-01-01T15:04:05Z");
    expect(tokyoIso(date)).toBe("2030-01-02T00:04:05+09:00");
    expect(tokyoDate(date)).toBe("2030-01-02");
  });
});

describe("RSS sources", () => {
  it("weatherFromRss parses today's item, temps from description", () => {
    const xml = `<rss><channel>
      <item><title>☀️ 晴れ 💧0%</title><guid isPermaLink="false">weather-2030-01-02</guid>
      <pubDate>Wed, 02 Jan 2030 00:00:00 GMT</pubDate>
      <description>気温（熊谷）：最低 2℃ / 最高 11℃</description></item>
    </channel></rss>`;
    const w = weatherFromRss(xml, "2030-01-02");
    expect(w.tempMax).toBe(11);
    expect(w.tempMin).toBe(2);
    expect(w.precipChance).toBe(0);
    expect(weatherFromRss(xml, "2030-01-03")).toBeNull();
  });
  it("weatherFromRss falls back to hourly temps when the JMA line is —/—", () => {
    const xml = `<rss><channel>
      <item><title>🌤 晴れ 💧0%</title><guid isPermaLink="false">weather-2030-01-02</guid>
      <pubDate>Wed, 02 Jan 2030 00:00:00 GMT</pubDate>
      <description>気温（熊谷）：最低 — / 最高 —\n0時 2℃ 💧0% 0.0mm\n12時 11℃ 💧0% 0.0mm</description></item>
    </channel></rss>`;
    const w = weatherFromRss(xml, "2030-01-02");
    expect(w.tempMax).toBe(11);
    expect(w.tempMin).toBe(2);
  });
  it("assetFromRss parses 前日比 yen and percent", () => {
    const xml = `<rss><channel><item><title>資産</title>
      <pubDate>Wed, 02 Jan 2030 00:00:00 GMT</pubDate>
      <description>純資産 ¥10,000,000 / 前日比 +¥50,000（+0.5%）</description>
      </item></channel></rss>`;
    const a = assetFromRss(xml);
    expect(a.deltaPercent).toBe(0.5);
    expect(a.delta).toBe(50000);
    expect(a.netAssets).toBe(10000000);
  });
});
