// Pure aggregation logic for statusboard-gas.
// No Apps Script globals are used here, so this file can be unit
// tested in Node (vitest) and loaded as-is by Apps Script, where all
// files share one global scope.
//
// Contract: see README.md. Sections that fail or are not configured
// yet are returned as null; the widget renders those as "—".

var SECTIONS = [
  "weather",
  "events",
  "health",
  "asset",
  "tasks",
  "reader",
  "gmail",
  "social",
  "ai",
  "alarm",
];

var CACHE_KEY = "statusboard:v2";
// 2 minutes (was 10): the widget now hopes to refresh hourly and
// reactions are collected every 15 minutes, so a 10-minute
// aggregate cache was a visible slice of the total delay. Each
// rebuild is one call per wired source GAS; at widget cadence
// that cost is negligible.
var CACHE_TTL_SECONDS = 120;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function num(value) {
  return typeof value === "number" && isFinite(value) ? value : null;
}

function str(value) {
  return typeof value === "string" && value !== "" ? value : null;
}

// Pick only the documented fields, with type checks. Anything
// unexpected becomes null so a malformed upstream response degrades
// to a partial failure instead of leaking arbitrary data.
function pickFields(source, spec) {
  if (!isPlainObject(source)) return null;
  var out = {};
  var hasValue = false;
  Object.keys(spec).forEach(function (key) {
    var value = spec[key] === "number" ? num(source[key]) : str(source[key]);
    out[key] = value;
    if (value !== null) hasValue = true;
  });
  return hasValue ? out : null;
}

function normalizeEvent(value) {
  return pickFields(value, { start: "string", title: "string" });
}

var NORMALIZERS = {
  weather: function (raw) {
    return pickFields(raw, {
      summary: "string",
      icon: "string",
      tempMax: "number",
      tempMin: "number",
      precipChance: "number",
      asOf: "string",
    });
  },
  // calendar-gas returns today's and tomorrow's events (Asia/Tokyo
  // days, kept for compatibility) plus `upcoming`: the events
  // starting at or after now through the next 30 days, nearest
  // first, which is what the widget draws so future plans fill
  // its event lines (owner's request 2026-12-20). `upcoming` is
  // null until calendar-gas serves it, and the widget then falls
  // back to today/tomorrow. Empty arrays are a valid "no events"
  // answer and stay distinct from a failed section (null).
  events: function (raw) {
    if (!isPlainObject(raw)) return null;
    if (!Array.isArray(raw.today) && !Array.isArray(raw.tomorrow)
        && !Array.isArray(raw.upcoming)) return null;
    var today = Array.isArray(raw.today)
      ? raw.today.map(normalizeEvent).filter(Boolean)
      : [];
    var tomorrow = Array.isArray(raw.tomorrow)
      ? raw.tomorrow.map(normalizeEvent).filter(Boolean)
      : [];
    var upcoming = Array.isArray(raw.upcoming)
      ? raw.upcoming.map(normalizeEvent).filter(Boolean)
      : null;
    return {
      today: today,
      tomorrow: tomorrow,
      upcoming: upcoming,
      next: normalizeEvent(raw.next),
      asOf: str(raw.asOf),
    };
  },
  health: function (raw) {
    return pickFields(raw, {
      weightDeltaKg: "number",
      weightAsOf: "string",
      sleepMinutes: "number",
      sleepAsOf: "string",
      stepsPreviousDay: "number",
      stepsAsOf: "string",
    });
  },
  asset: function (raw) {
    return pickFields(raw, {
      netAssets: "number",
      delta: "number",
      deltaPercent: "number",
      asOf: "string",
    });
  },
  // tasks-gas action=list returns the open tasks; counting happens
  // here. `today` is an Asia/Tokyo date string (YYYY-MM-DD); due
  // values are compared by their date part only.
  tasks: function (raw, context) {
    var list = Array.isArray(raw)
      ? raw
      : isPlainObject(raw) && Array.isArray(raw.tasks)
        ? raw.tasks
        : null;
    if (!list) return null;
    var today = context && context.today;
    var dueToday = 0;
    var overdue = 0;
    list.forEach(function (task) {
      if (!isPlainObject(task)) return;
      var due = str(task.due) || str(task.dueDate);
      if (!due || !today) return;
      var dueDate = due.slice(0, 10);
      if (dueDate === today) dueToday += 1;
      else if (dueDate < today) overdue += 1;
    });
    return { dueToday: dueToday, overdue: overdue, asOf: context.nowIso };
  },
  // reader-gas statusboard_summary: `unread` is the reader's overall
  // unread count (no longer shown by the widget); `snsUnread` is the
  // unread SNS notifications (the five 個人 feeds), drawn as badges,
  // and `snsUnreadBySns` splits it into X / Instagram / Threads
  // (null per service when that service's feeds could not be
  // fetched; the whole split is null until reader-gas serves it,
  // and the widget then falls back to the single total badge).
  reader: function (raw) {
    var out = pickFields(raw, { unread: "number", snsUnread: "number", asOf: "string" })
      || { unread: null, snsUnread: null, asOf: null };
    out.snsUnreadBySns = isPlainObject(raw)
      ? pickFields(raw.snsUnreadBySns, {
          x: "number",
          instagram: "number",
          threads: "number",
        })
      : null;
    return out.unread === null && out.snsUnread === null
      && out.asOf === null && out.snsUnreadBySns === null ? null : out;
  },
  gmail: function (raw) {
    return pickFields(raw, { unread: "number", asOf: "string" });
  },
  // social-gas action=statusboard_summary returns this flat summary
  // shape; accept only the documented fields and ignore the rest.
  // (The older sns_counts response is nested and does not match.)
  social: function (raw) {
    var out = pickFields(raw, {
      followers: "number",
      followersDelta: "number",
      newComments: "number",
      reactions: "number",
      asOf: "string",
    });
    if (!out) return null;
    // Per-SNS reaction counts for the widget badges; each count
    // is type-checked, anything malformed becomes null per field.
    out.reactionsBySns = pickFields(raw.reactionsBySns, {
      x: "number",
      instagram: "number",
      threads: "number",
    });
    return out;
  },
  ai: function (raw) {
    return pickFields(raw, {
      unreadReplies: "number",
      pending: "number",
      asOf: "string",
    });
  },
  alarm: function (raw) {
    return pickFields(raw, { nextAt: "string", label: "string" });
  },
};

// Normalize one raw upstream payload. Returns null on any problem.
function normalizeSection(name, raw, context) {
  var normalize = NORMALIZERS[name];
  if (!normalize) return null;
  try {
    return normalize(raw, context || {});
  } catch (err) {
    return null;
  }
}

// Build the response body from per-section raw results.
// `results` maps section name -> raw payload (or undefined/null when
// the source is not configured or the fetch failed).
function buildResponse(results, context) {
  var body = { ok: true, generatedAt: context.nowIso };
  SECTIONS.forEach(function (name) {
    body[name] = normalizeSection(name, results ? results[name] : null, context);
  });
  return body;
}

// Constant-time-ish token comparison. Empty configured token never
// authenticates (fail closed when the property is not set).
function tokenMatches(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string") return false;
  if (expected === "" || provided.length !== expected.length) return false;
  var diff = 0;
  for (var i = 0; i < provided.length; i += 1) {
    diff |= provided.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

// Cache wrapper. `cache` is a minimal {get, put} pair so tests can
// substitute a fake; in Apps Script it wraps CacheService.
function getCachedOrBuild(cache, build) {
  var cached = null;
  try {
    cached = cache.get(CACHE_KEY);
  } catch (err) {
    cached = null;
  }
  if (cached) {
    try {
      return JSON.parse(cached);
    } catch (err) {
      // fall through and rebuild
    }
  }
  var body = build();
  try {
    cache.put(CACHE_KEY, JSON.stringify(body), CACHE_TTL_SECONDS);
  } catch (err) {
    // Caching is best-effort; the response is still returned.
  }
  return body;
}

// Asia/Tokyo ISO 8601 with offset, without relying on the script
// time zone setting. JST is UTC+9 year-round.
function tokyoIso(date) {
  var shifted = new Date(date.getTime() + 9 * 60 * 60 * 1000);
  return shifted.toISOString().replace(/\.\d{3}Z$/, "+09:00");
}

function tokyoDate(date) {
  return tokyoIso(date).slice(0, 10);
}


// --- RSS sources (weather / asset) ---
// These two sections read the existing token-gated RSS feeds
// instead of a dedicated summary action, so the summary
// endpoints in weather-gas / asset-gas can be closed. The RSS
// tokens stay in script properties (WEATHER_GAS_TOKEN /
// ASSET_GAS_TOKEN now hold the RSS tokens); nothing personal
// is exposed beyond what the feeds already carry to /reader.
function decodeXmlText(text) {
  return String(text || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, "&").trim();
}
function parseRssItems(xml) {
  if (typeof xml !== "string") return [];
  var items = [];
  var re = /<item>([\s\S]*?)<\/item>/g, m;
  while ((m = re.exec(xml)) !== null) {
    var body = m[1], item = {};
    ["title", "description", "pubDate", "guid"].forEach(function (tag) {
      var t = body.match(new RegExp("<" + tag + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + tag + ">"));
      item[tag] = t ? decodeXmlText(t[1]) : "";
    });
    items.push(item);
  }
  return items;
}
function weatherFromRss(xml, today) {
  var items = parseRssItems(xml);
  var item = null;
  items.forEach(function (it) {
    if (it.guid === "weather-" + today) item = it;
  });
  if (!item) return null;
  var rest = item.title, precip = null, tempMax = null, tempMin = null;
  var pop = rest.match(/💧\s*(-?\d+(?:\.\d+)?)%\s*$/);
  if (pop) { precip = Number(pop[1]); rest = rest.slice(0, pop.index).trim(); }
  var temp = rest.match(/(-?\d+(?:\.\d+)?|\?)\s*°\s*\/\s*(-?\d+(?:\.\d+)?|\?)\s*°\s*$/);
  if (temp) {
    tempMax = temp[1] === "?" ? null : Number(temp[1]);
    tempMin = temp[2] === "?" ? null : Number(temp[2]);
    rest = rest.slice(0, temp.index).trim();
  }
  if (tempMax === null || tempMin === null) {
    var jma = item.description.match(/気温（熊谷）：最低\s*(-?\d+(?:\.\d+)?|—)℃?\s*(?:（[^）]*）)?\s*\/\s*最高\s*(-?\d+(?:\.\d+)?|—)℃?/);
    if (jma) {
      if (tempMin === null && jma[1] !== "—") tempMin = Number(jma[1]);
      if (tempMax === null && jma[2] !== "—") tempMax = Number(jma[2]);
    }
    if (tempMax === null || tempMin === null) {
      var hours = [];
      item.description.split("\n").forEach(function (line) {
        var h = line.trim().match(/^\d{1,2}時\s+(-?\d+(?:\.\d+)?)℃/);
        if (h) hours.push(Number(h[1]));
      });
      if (hours.length) {
        if (tempMax === null) tempMax = Math.max.apply(null, hours);
        if (tempMin === null) tempMin = Math.min.apply(null, hours);
      }
    }
  }
  var parts = rest.split(/\s+/).filter(Boolean);
  return {
    summary: parts.length > 1 ? parts.slice(1).join(" ") : null,
    icon: parts.length ? parts[0] : null,
    tempMax: tempMax, tempMin: tempMin, precipChance: precip,
    asOf: item.pubDate ? tokyoIso(new Date(item.pubDate)) : null,
  };
}
function assetFromRss(xml) {
  var items = parseRssItems(xml);
  if (!items.length) return null;
  var text = items[0].description + "\n" + items[0].title;
  var m = text.match(/前日比\s*([+-±])¥([\d,]+)\s*[（(]([+-±]?\d+(?:\.\d+)?)%[）)]/);
  var net = text.match(/純資産\s*[¥￥]?([\d,]+)円?/);
  if (!m && !net) return null;
  return {
    netAssets: net ? Number(net[1].replace(/,/g, "")) : null,
    delta: m ? (m[1] === "-" ? -1 : 1) * Number(m[2].replace(/,/g, "")) : null,
    deltaPercent: m ? Number(m[3].replace("±", "")) : null,
    asOf: items[0].pubDate ? tokyoIso(new Date(items[0].pubDate)) : null,
  };
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    SECTIONS: SECTIONS,
    CACHE_KEY: CACHE_KEY,
    CACHE_TTL_SECONDS: CACHE_TTL_SECONDS,
    normalizeSection: normalizeSection,
    buildResponse: buildResponse,
    tokenMatches: tokenMatches,
    getCachedOrBuild: getCachedOrBuild,
    tokyoIso: tokyoIso,
    tokyoDate: tokyoDate,
    parseRssItems: parseRssItems,
    weatherFromRss: weatherFromRss,
    assetFromRss: assetFromRss,
  };
}
