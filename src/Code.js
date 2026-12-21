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
//   URLFETCH_STATS_TOKEN dedicated token for action=urlfetch_stats
//                        only (the widget token cannot read the
//                        aggregate; unset means stats fail closed)
//   <SECTION>_GAS_URL   /exec URL of the source GAS, e.g. TASKS_GAS_URL
//   <SECTION>_GAS_TOKEN read-only token for that source, if it needs one
// A section whose URL property is unset is returned as null, so
// sources can be wired up one at a time.
//
// The web board (/smartboard/) signs in instead of embedding the
// token: Google sign-in or a one-month magic link (see auth.js),
// and only a live session is handed STATUSBOARD_TOKEN
// (action=smartboard_token). Extra properties for that:
//   AVAILABLE_GMAILS, GOOGLE_OAUTH_CLIENT_ID, and the managed
//   SMARTBOARD_OWNER_SESSIONS / SMARTBOARD_SHARE_SESSIONS.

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

function smartboardAuth(props) {
  return createSmartboardAuth({
    store: {
      get: function (key) { return props.getProperty(key); },
      set: function (key, value) { props.setProperty(key, value); },
    },
    hash: function (token) {
      return Utilities.computeDigest(
        Utilities.DigestAlgorithm.SHA_256, String(token)
      ).map(function (byte) {
        return (((byte % 256) + 256) % 256).toString(16).padStart(2, "0");
      }).join("");
    },
    newToken: function () {
      return (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, "");
    },
    now: function () { return new Date(); },
    statusboardToken: function () {
      return props.getProperty("STATUSBOARD_TOKEN");
    },
    verifyIdToken: function (idToken) {
      if (!idToken) throw new Error("missing id token");
      var response = UrlFetchApp.fetch(
        "https://oauth2.googleapis.com/tokeninfo?id_token=" +
          encodeURIComponent(idToken),
        { muteHttpExceptions: true }
      );
      if (response.getResponseCode() !== 200) {
        throw new Error("token verification failed");
      }
      return smartboardCheckIdTokenPayload(
        JSON.parse(response.getContentText()),
        props.getProperty("GOOGLE_OAUTH_CLIENT_ID"),
        String(props.getProperty("AVAILABLE_GMAILS") || "").split(","),
        Math.floor(Date.now() / 1000)
      );
    },
  });
}

// Sign-in actions run under the script lock: sessions live in
// script properties, so read-modify-write must not race.
function handleSmartboardAction(params, props) {
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var auth = smartboardAuth(props);
    if (params.action === "exchange_session") {
      return auth.exchangeSession(params.id_token);
    }
    if (params.action === "issue_share" || params.action === "revoke_share") {
      return auth.manageShare(params.action, params.session_token);
    }
    if (params.action === "revoke_session") {
      return auth.revokeSession(params.session_token);
    }
    return auth.deliverToken(params.session_token, params.share_token);
  } finally {
    lock.releaseLock();
  }
}

var SMARTBOARD_ACTIONS = [
  "exchange_session",
  "issue_share",
  "revoke_share",
  "revoke_session",
  "smartboard_token",
];

function doGet(e) {
  try {
  var props = PropertiesService.getScriptProperties();
  var params = (e && e.parameter) || {};
  if (SMARTBOARD_ACTIONS.indexOf(params.action) !== -1) {
    return jsonResponse(handleSmartboardAction(params, props));
  }
  var provided = params.token;
  // The UrlFetch aggregate requires its own dedicated token; the
  // widget's STATUSBOARD_TOKEN does not unlock it, and while
  // URLFETCH_STATS_TOKEN is unset the readout fails closed.
  if (params.action === "urlfetch_stats") {
    if (!tokenMatches(provided, props.getProperty("URLFETCH_STATS_TOKEN"))) {
      return jsonResponse({ ok: false });
    }
    return jsonResponse(getUrlFetchStats_());
  }
  if (!tokenMatches(provided, props.getProperty("STATUSBOARD_TOKEN"))) {
    return jsonResponse({ ok: false });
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
  } finally {
    flushUrlFetchCountAtExit_();
  }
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

// --- UrlFetch usage meter -------------------------------------------
// Counts UrlFetchApp.fetch / fetchAll calls per Pacific-time day in
// script properties (urlfetch_count_YYYY-MM-DD, last 14 days kept;
// fetchAll counts once per request), so daily quota consumption can
// be read back via action=urlfetch_stats (behind the dedicated
// URLFETCH_STATS_TOKEN in doGet; the widget token cannot read it and
// there is no unauthenticated stats response).
// Counts accumulate in execution memory (pending) and are flushed to
// script properties only when pending reaches 50, when a fetch
// happens at least 10 seconds after the first pending count AND at
// least 20 are pending, before the stats are read (regardless of
// the pending count), or at doGet exit only when at least 20 are
// pending (flushUrlFetchCountAtExit_ in a finally). One flush is one
// getProperty + one setProperty for the day key, plus pruning of day
// keys older than 14 days, under the script lock so concurrent
// executions cannot overwrite each other's increment; if the lock
// cannot be taken quickly the pending counts are discarded instead
// of blocking. Best-effort undercounting is accepted by design: an
// execution that fetched fewer than 20 times writes nothing at exit
// (its counts are discarded, so small executions cause no
// Properties read/write at all), and lock contention discards
// counts too. The meter reports a lower bound, never an exact
// total. Any metering failure is swallowed and never blocks the
// real request, and metering itself uses no UrlFetch.
var urlFetchPending_ = 0;
var urlFetchPendingSince_ = 0;
var urlFetchPendingDate_ = "";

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

function discardUrlFetchPending_() {
  urlFetchPending_ = 0;
  urlFetchPendingSince_ = 0;
  urlFetchPendingDate_ = "";
}

function flushUrlFetchCount_() {
  var lock = null;
  var locked = false;
  try {
    if (!urlFetchPending_) return;
    // Serialize the get+set below across concurrent executions so
    // increments cannot overwrite each other. Short tryLock only:
    // metering must not block the real work, so on contention the
    // pending counts are discarded (best-effort undercount). Where
    // LockService is unavailable (unit tests), flush unlocked.
    try {
      if (typeof LockService !== "undefined" && LockService
          && typeof LockService.getScriptLock === "function") {
        lock = LockService.getScriptLock();
        if (lock && typeof lock.tryLock === "function") {
          if (!lock.tryLock(1000)) {
            discardUrlFetchPending_();
            return;
          }
          locked = true;
        }
      }
    } catch (err) { lock = null; locked = false; }
    try {
      var n = urlFetchPending_;
      var date = urlFetchPendingDate_;
      discardUrlFetchPending_();
      var props = PropertiesService.getScriptProperties();
      var key = "urlfetch_count_" + date;
      var current = parseInt(props.getProperty(key), 10);
      props.setProperty(key, String((isFinite(current) && current > 0 ? current : 0) + n));
      try {
        if (typeof props.getProperties === "function"
          && typeof props.deleteProperty === "function") {
          var cutoffDate = new Date(date + "T00:00:00Z");
          cutoffDate.setUTCDate(cutoffDate.getUTCDate() - 13);
          var cutoff = cutoffDate.toISOString().slice(0, 10);
          Object.keys(props.getProperties() || {}).forEach(function (k) {
            var m = /^urlfetch_count_(\d{4}-\d{2}-\d{2})$/.exec(k);
            if (m && m[1] < cutoff) props.deleteProperty(k);
          });
        }
      } catch (err) { /* cleanup is best-effort */ }
    } finally {
      if (locked && lock && typeof lock.releaseLock === "function") {
        try { lock.releaseLock(); } catch (err) { /* ignore */ }
      }
    }
  } catch (err) { /* metering must never block the real request */ }
}

// Entry-point exit flush: only 20+ pending counts are worth a
// Properties read/write. Fewer are discarded, so an execution that
// fetched once (or a handful of times) touches Properties not at
// all for metering. Best-effort undercount by design (see above);
// urlfetch_stats still flushes regardless of the count.
function flushUrlFetchCountAtExit_() {
  try {
    if (urlFetchPending_ < 20) {
      discardUrlFetchPending_();
      return;
    }
  } catch (err) { /* fall through to the flush below */ }
  flushUrlFetchCount_();
}

function recordUrlFetch_(count) {
  try {
    var n = Math.floor(Number(count == null ? 1 : count));
    if (!isFinite(n) || n <= 0) return;
    var now = Date.now();
    var today = urlFetchPacificDate_();
    if (urlFetchPending_ > 0 && urlFetchPendingDate_ !== today) {
      // Day rollover: flush a worthwhile batch, discard a small one
      // rather than paying a Properties write for it.
      flushUrlFetchCountAtExit_();
    }
    if (urlFetchPending_ === 0) {
      urlFetchPendingSince_ = now;
      urlFetchPendingDate_ = today;
    }
    urlFetchPending_ += n;
    if (urlFetchPending_ >= 50
        || (urlFetchPending_ >= 20 && now - urlFetchPendingSince_ >= 10000)) {
      flushUrlFetchCount_();
    }
  } catch (err) { /* metering must never block the real request */ }
}

function getUrlFetchStats_() {
  flushUrlFetchCount_();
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

// The smartboard sign-in path fetches once per exchange_session: the
// Google tokeninfo verification inside smartboardAuth (which throws
// before fetching when id_token is missing; no other smartboard
// action fetches). Count that fetch at the handleSmartboardAction
// entry point so the auth code itself stays untouched.
var handleSmartboardActionOriginal_ = handleSmartboardAction;
handleSmartboardAction = function (params, props) {
  if (params && params.action === "exchange_session" && params.id_token) {
    recordUrlFetch_(1);
  }
  return handleSmartboardActionOriginal_(params, props);
};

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
    flushUrlFetchCount_: flushUrlFetchCount_,
    flushUrlFetchCountAtExit_: flushUrlFetchCountAtExit_,
    getUrlFetchStats_: getUrlFetchStats_,
    meteredUrlFetch_: meteredUrlFetch_,
    meteredUrlFetchAll_: meteredUrlFetchAll_,
  };
}
