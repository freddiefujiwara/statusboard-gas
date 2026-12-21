// statusboard-gas: aggregator API for the StatusBoard widget.
// Design: freddiefujiwara/statusboard DESIGN.md.
//
// The widget makes one GET with a dedicated token. This script calls
// each source GAS through its /exec API (never another GAS's
// spreadsheet), caches the aggregate for 2 minutes, and returns
// failed/unconfigured sections as null.
//
// Script properties (values are never committed to this repository):
//   STATUSBOARD_TOKEN   token the widget presents
//   <SECTION>_GAS_URL   /exec URL of the source GAS, e.g. TASKS_GAS_URL
//   <SECTION>_GAS_TOKEN read-only token for that source, if it needs one
// A section whose URL property is unset is returned as null, so
// sources can be wired up one at a time.

// Upstream action per section. Most sources still need a dedicated
// read-only summary action (see README "次に必要な作業"); the action
// name is fixed here so each source GAS can implement against it.
// tasks-gas (action=list) already exists, and social-gas provides
// statusboard_summary with the flat summary shape the normalizer in
// aggregate.js expects (the older sns_counts response is nested and
// would normalize to null).
var SOURCE_ACTIONS = {
  weather: "rss",
  events: "statusboard_summary",
  health: "statusboard_summary",
  asset: "dashboard_rss",
  tasks: "list",
  reader: "statusboard_summary",
  gmail: "statusboard_summary",
  social: "statusboard_summary",
  ai: "statusboard_summary",
  alarm: "statusboard_summary",
};

// --- UrlFetch usage meter -------------------------------------------
// Counts UrlFetchApp.fetch / fetchAll calls per Pacific-time day in
// script properties (urlfetch_count_YYYY-MM-DD, last 14 days kept;
// fetchAll counts once per request), so daily quota consumption can
// be read back via action=urlfetch_stats. Metering is best-effort:
// any failure is swallowed and never blocks the real request, and
// metering itself uses no UrlFetch.
function urlFetchPacificDate_(date) {
  date = date || new Date();
  try {
    if (typeof Utilities !== "undefined" && Utilities
      && typeof Utilities.formatDate === "function") {
      return Utilities.formatDate(date, "America/Los_Angeles", "yyyy-MM-dd");
    }
  } catch (err) { /* fall through to Intl */ }
  var parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(date);
  var part = function (type) {
    return parts.filter(function (p) { return p.type === type; })[0].value;
  };
  return part("year") + "-" + part("month") + "-" + part("day");
}

function recordUrlFetch_(count) {
  try {
    var n = Math.floor(Number(count == null ? 1 : count));
    if (!isFinite(n) || n <= 0) return;
    var props = PropertiesService.getScriptProperties();
    var today = urlFetchPacificDate_();
    var key = "urlfetch_count_" + today;
    var current = parseInt(props.getProperty(key), 10);
    props.setProperty(key, String((isFinite(current) && current > 0 ? current : 0) + n));
    try {
      if (typeof props.getProperties === "function"
        && typeof props.deleteProperty === "function") {
        var cutoffDate = new Date(today + "T00:00:00Z");
        cutoffDate.setUTCDate(cutoffDate.getUTCDate() - 13);
        var cutoff = cutoffDate.toISOString().slice(0, 10);
        Object.keys(props.getProperties() || {}).forEach(function (k) {
          var m = /^urlfetch_count_(\d{4}-\d{2}-\d{2})$/.exec(k);
          if (m && m[1] < cutoff) props.deleteProperty(k);
        });
      }
    } catch (err) { /* cleanup is best-effort */ }
  } catch (err) { /* metering must never block the real request */ }
}

function getUrlFetchStats_() {
  var counts = {};
  try {
    var all = PropertiesService.getScriptProperties().getProperties() || {};
    Object.keys(all).sort().forEach(function (k) {
      var m = /^urlfetch_count_(\d{4}-\d{2}-\d{2})$/.exec(k);
      if (!m) return;
      var n = parseInt(all[k], 10);
      if (isFinite(n)) counts[m[1]] = n;
    });
  } catch (err) { /* return whatever was collected */ }
  return { ok: true, counts: counts };
}

function meteredUrlFetch_(url, options) {
  recordUrlFetch_(1);
  return options === undefined
    ? UrlFetchApp.fetch(url)
    : UrlFetchApp.fetch(url, options);
}

function meteredUrlFetchAll_(requests) {
  recordUrlFetch_(Array.isArray(requests) ? requests.length : 0);
  return UrlFetchApp.fetchAll(requests);
}

function doGet(e) {
  var props = PropertiesService.getScriptProperties();
  var provided = e && e.parameter ? e.parameter.token : null;
  if (!tokenMatches(provided, props.getProperty("STATUSBOARD_TOKEN"))) {
    return jsonResponse({ ok: false });
  }
  if (e && e.parameter && e.parameter.action === "urlfetch_stats") {
    return jsonResponse(getUrlFetchStats_());
  }

  var cache = CacheService.getScriptCache();
  var body = getCachedOrBuild(
    {
      get: function (key) {
        return cache.get(key);
      },
      put: function (key, value, ttl) {
        cache.put(key, value, ttl);
      },
    },
    function () {
      var now = new Date();
      return buildResponse(fetchSections(props), {
        nowIso: tokyoIso(now),
        today: tokyoDate(now),
      });
    }
  );
  return jsonResponse(body);
}

// Fetch every configured source in parallel. Returns a map of
// section name -> parsed JSON, with null for unconfigured sources
// and for any fetch/parse failure (partial failure is expected).
function fetchSections(props) {
  var results = {};
  var requests = [];
  var names = [];

  SECTIONS.forEach(function (name) {
    results[name] = null;
    var url = props.getProperty(name.toUpperCase() + "_GAS_URL");
    if (!url) return;
    var token = props.getProperty(name.toUpperCase() + "_GAS_TOKEN");
    var separator = url.indexOf("?") === -1 ? "?" : "&";
    var fullUrl =
      url +
      separator +
      "action=" +
      encodeURIComponent(SOURCE_ACTIONS[name]) +
      (token ? "&token=" + encodeURIComponent(token) : "");
    requests.push({ url: fullUrl, muteHttpExceptions: true });
    names.push(name);
  });

  if (requests.length === 0) return results;

  var responses;
  try {
    responses = meteredUrlFetchAll_(requests);
  } catch (err) {
    return results;
  }
  responses.forEach(function (response, i) {
    try {
      if (response.getResponseCode() !== 200) return;
      var text = response.getContentText();
      if (names[i] === "weather") {
        results[names[i]] = weatherFromRss(text, tokyoDate(new Date()));
      } else if (names[i] === "asset") {
        results[names[i]] = assetFromRss(text);
      } else {
        results[names[i]] = JSON.parse(text);
      }
    } catch (err) {
      results[names[i]] = null;
    }
  });
  return results;
}

function jsonResponse(body) {
  return ContentService.createTextOutput(JSON.stringify(body)).setMimeType(
    ContentService.MimeType.JSON
  );
}

// Node (vitest) only; Apps Script has no module object and ignores this.
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    SOURCE_ACTIONS: SOURCE_ACTIONS,
    doGet: doGet,
    fetchSections: fetchSections,
    recordUrlFetch_: recordUrlFetch_,
    getUrlFetchStats_: getUrlFetchStats_,
    meteredUrlFetch_: meteredUrlFetch_,
    meteredUrlFetchAll_: meteredUrlFetchAll_,
  };
}
