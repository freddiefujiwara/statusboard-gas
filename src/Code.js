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
  var props = PropertiesService.getScriptProperties();
  var params = (e && e.parameter) || {};
  if (SMARTBOARD_ACTIONS.indexOf(params.action) !== -1) {
    return jsonResponse(handleSmartboardAction(params, props));
  }
  var provided = params.token;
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
    responses = UrlFetchApp.fetchAll(requests);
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
  module.exports = { SOURCE_ACTIONS: SOURCE_ACTIONS };
}
