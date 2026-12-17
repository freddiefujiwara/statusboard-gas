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

var CACHE_KEY = "statusboard:v1";
var CACHE_TTL_SECONDS = 600; // 10 minutes (design range: 5-15)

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
  // days); the widget shows the upcoming ones across both days,
  // nearest first. Empty arrays are a valid "no events" answer and
  // stay distinct from a failed section (null).
  events: function (raw) {
    if (!isPlainObject(raw)) return null;
    if (!Array.isArray(raw.today) && !Array.isArray(raw.tomorrow)) return null;
    var today = Array.isArray(raw.today)
      ? raw.today.map(normalizeEvent).filter(Boolean)
      : [];
    var tomorrow = Array.isArray(raw.tomorrow)
      ? raw.tomorrow.map(normalizeEvent).filter(Boolean)
      : [];
    return {
      today: today,
      tomorrow: tomorrow,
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
  reader: function (raw) {
    return pickFields(raw, { unread: "number", asOf: "string" });
  },
  gmail: function (raw) {
    return pickFields(raw, { unread: "number", asOf: "string" });
  },
  // social-gas action=statusboard_summary returns this flat summary
  // shape; accept only the documented fields and ignore the rest.
  // (The older sns_counts response is nested and does not match.)
  social: function (raw) {
    return pickFields(raw, {
      followers: "number",
      followersDelta: "number",
      newComments: "number",
      reactions: "number",
      asOf: "string",
    });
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
  };
}
