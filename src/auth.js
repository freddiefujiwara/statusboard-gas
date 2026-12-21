// Smartboard sign-in for statusboard-gas.
//
// The widget keeps using the dedicated STATUSBOARD_TOKEN. The web
// board (/smartboard/) never embeds that token: the owner signs in
// with Google (or opens a one-month magic link), and only then does
// this GAS hand the token to the browser (action=smartboard_token),
// the same shape as the other owner-only apps (presence / health).
//
// Sessions are stored hashed in script properties (this GAS has no
// spreadsheet of its own), one JSON array per kind:
//   SMARTBOARD_OWNER_SESSIONS  Google sign-in sessions (30 days,
//                              several devices may coexist)
//   SMARTBOARD_SHARE_SESSIONS  magic-link sessions (30 days,
//                              reissuing revokes the previous link)
// Required properties (values never committed):
//   AVAILABLE_GMAILS         comma-separated owner emails
//   GOOGLE_OAUTH_CLIENT_ID   client ID used to verify ID tokens
//   STATUSBOARD_TOKEN        delivered after sign-in (existing)
//
// Everything here is pure logic with injected dependencies (store,
// hash, token generator, clock, ID-token verifier) so it can be
// unit tested in Node; Code.js wires in the Apps Script services.

var SMARTBOARD_TTL_SECONDS = 30 * 24 * 60 * 60;

var SMARTBOARD_SESSION_KEYS = {
  owner: "SMARTBOARD_OWNER_SESSIONS",
  share: "SMARTBOARD_SHARE_SESSIONS",
};

function smartboardParseSessions(raw) {
  if (typeof raw !== "string" || raw === "") return [];
  var parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(function (row) {
    return row && typeof row === "object" &&
      typeof row.hash === "string" && row.hash !== "" &&
      typeof row.expires_at === "string" && row.expires_at !== "";
  }).map(function (row) {
    return {
      hash: row.hash,
      issued_at: typeof row.issued_at === "string" ? row.issued_at : "",
      expires_at: row.expires_at,
      revoked_at: typeof row.revoked_at === "string" ? row.revoked_at : "",
    };
  });
}

function smartboardIsLive(row, nowIso) {
  return !row.revoked_at && row.expires_at > nowIso;
}

// Drop rows that can never authenticate again so the property does
// not grow without bound.
function smartboardPrune(rows, nowIso) {
  return rows.filter(function (row) {
    return smartboardIsLive(row, nowIso);
  });
}

function createSmartboardAuth(deps) {
  function load(kind) {
    return smartboardParseSessions(deps.store.get(SMARTBOARD_SESSION_KEYS[kind]));
  }

  function save(kind, rows) {
    deps.store.set(SMARTBOARD_SESSION_KEYS[kind], JSON.stringify(rows));
  }

  function issue(kind, revokePrevious) {
    var now = deps.now();
    var nowIso = now.toISOString();
    var expiresIso = new Date(
      now.getTime() + SMARTBOARD_TTL_SECONDS * 1000
    ).toISOString();
    var rows = smartboardPrune(load(kind), nowIso);
    if (revokePrevious) {
      rows = rows.map(function (row) {
        return {
          hash: row.hash,
          issued_at: row.issued_at,
          expires_at: row.expires_at,
          revoked_at: nowIso,
        };
      });
    }
    var token = deps.newToken();
    rows.push({
      hash: deps.hash(token),
      issued_at: nowIso,
      expires_at: expiresIso,
      revoked_at: "",
    });
    save(kind, rows);
    return { token: token, expires_at: expiresIso, ttl_seconds: SMARTBOARD_TTL_SECONDS };
  }

  function validate(kind, token) {
    if (typeof token !== "string" || token === "") return false;
    var nowIso = deps.now().toISOString();
    var hash = deps.hash(token);
    return load(kind).some(function (row) {
      return row.hash === hash && smartboardIsLive(row, nowIso);
    });
  }

  function revoke(kind, token) {
    var nowIso = deps.now().toISOString();
    var hash = typeof token === "string" && token !== "" ? deps.hash(token) : "";
    var rows = smartboardPrune(load(kind), nowIso).map(function (row) {
      if (hash !== "" && row.hash === hash) {
        return {
          hash: row.hash,
          issued_at: row.issued_at,
          expires_at: row.expires_at,
          revoked_at: nowIso,
        };
      }
      return row;
    });
    save(kind, rows);
    return { revoked: true };
  }

  function revokeAll(kind) {
    var nowIso = deps.now().toISOString();
    save(kind, smartboardPrune(load(kind), nowIso).map(function (row) {
      return {
        hash: row.hash,
        issued_at: row.issued_at,
        expires_at: row.expires_at,
        revoked_at: nowIso,
      };
    }));
    return { revoked: true };
  }

  var unauthorized = { status: 401, error: "unauthorized" };

  // action=exchange_session&id_token=... -> owner session.
  // deps.verifyIdToken throws on any verification failure.
  function exchangeSession(idToken) {
    try {
      deps.verifyIdToken(idToken);
    } catch (err) {
      return unauthorized;
    }
    var issued = issue("owner", false);
    return {
      session_token: issued.token,
      expires_at: issued.expires_at,
      ttl_seconds: issued.ttl_seconds,
    };
  }

  // action=issue_share / revoke_share (owner session only).
  function manageShare(action, sessionToken) {
    if (!validate("owner", sessionToken)) return unauthorized;
    if (action === "issue_share") {
      var issued = issue("share", true);
      return {
        share_token: issued.token,
        expires_at: issued.expires_at,
        ttl_seconds: issued.ttl_seconds,
      };
    }
    return revokeAll("share");
  }

  function revokeSession(sessionToken) {
    return revoke("owner", sessionToken);
  }

  // action=smartboard_token with a live owner or magic-link
  // session: deliver the aggregate token to the signed-in browser.
  // Without a live session nothing is delivered (fail closed when
  // the token property itself is unset, too).
  function deliverToken(sessionToken, shareToken) {
    var allowed = validate("owner", sessionToken) || validate("share", shareToken);
    if (!allowed) return unauthorized;
    var token = deps.statusboardToken();
    if (typeof token !== "string" || token === "") return unauthorized;
    return { statusboard_token: token };
  }

  return {
    exchangeSession: exchangeSession,
    manageShare: manageShare,
    revokeSession: revokeSession,
    deliverToken: deliverToken,
    validateOwner: function (token) { return validate("owner", token); },
    validateShare: function (token) { return validate("share", token); },
  };
}

// Verify a Google ID token payload (from tokeninfo) against the
// configured client ID and owner allowlist. Returns the email, or
// throws. Pure: the tokeninfo fetch itself lives in Code.js.
function smartboardCheckIdTokenPayload(payload, clientId, allowedEmails, nowSeconds) {
  if (!payload || typeof payload !== "object") throw new Error("invalid payload");
  if (!clientId) throw new Error("missing GOOGLE_OAUTH_CLIENT_ID");
  if (payload.iss !== "accounts.google.com" &&
      payload.iss !== "https://accounts.google.com") {
    throw new Error("invalid iss");
  }
  if (payload.aud !== clientId) throw new Error("invalid aud");
  var exp = Number(payload.exp || 0);
  if (!isFinite(exp) || exp <= nowSeconds) throw new Error("token expired");
  if (payload.email_verified !== true && payload.email_verified !== "true") {
    throw new Error("email not verified");
  }
  var email = typeof payload.email === "string" ? payload.email.toLowerCase() : "";
  if (!email) throw new Error("missing email");
  var allowed = (allowedEmails || []).map(function (value) {
    return String(value).trim().toLowerCase();
  }).filter(Boolean);
  if (allowed.indexOf(email) === -1) throw new Error("forbidden email");
  return email;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    SMARTBOARD_TTL_SECONDS: SMARTBOARD_TTL_SECONDS,
    SMARTBOARD_SESSION_KEYS: SMARTBOARD_SESSION_KEYS,
    smartboardParseSessions: smartboardParseSessions,
    createSmartboardAuth: createSmartboardAuth,
    smartboardCheckIdTokenPayload: smartboardCheckIdTokenPayload,
  };
}
