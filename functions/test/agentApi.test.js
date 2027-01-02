const test = require("node:test");
const assert = require("node:assert/strict");
const { initializeApp, deleteApp } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");

const { Timestamp } = require("firebase-admin/firestore");
const oauth = require("../oauth");
const {
  OAUTH_CLIENTS_COLLECTION,
  OAUTH_AUTH_CODES_COLLECTION,
  AGENT_ACCESS_TOKENS_COLLECTION,
  OAUTH_RATE_LIMITS_COLLECTION,
  AGENT_AUDIT_LOGS_COLLECTION,
  EVENTS_COLLECTION,
  REMINDERS_COLLECTION,
  RATE_LIMITS,
  createAgentApiHandler,
} = require("../agentApi");

const BOB_UID = "bob_agent_test";
const BOB_EMAIL = "bob@example.test";

const PROJECT_ID = "demo-eventflow";
const ALLOWED_ORIGIN = "https://eventflow.example.test";
const TEST_CLIENT_ID = "eventflow-agensi-local";
const DISABLED_CLIENT_ID = "eventflow-disabled-client";
const SECRET_CLIENT_ID = "eventflow-bad-secret-client";
const REDIRECT_URI = "http://127.0.0.1:49152/callback";
const ALICE_UID = "alice_agent_test";
const ALICE_EMAIL = "alice@example.test";
const BASE_TIME_MS = Date.UTC(2027, 0, 2, 12, 0, 0);

let app;
let db;
let baselineAuditIds = new Set();
let baselineRateLimitIds = new Set();
const trackedRefs = new Set();

function trackRef(ref) {
  trackedRefs.add(ref.path);
  return ref;
}

function createMockRes() {
  const headers = new Map();
  let statusCode = null;
  let jsonBody = undefined;
  let ended = false;

  const res = {
    headersSent: false,
    setHeader(key, value) {
      headers.set(String(key).toLowerCase(), value);
      return res;
    },
    getHeader(key) {
      return headers.get(String(key).toLowerCase());
    },
    status(code) {
      statusCode = code;
      return res;
    },
    json(payload) {
      jsonBody = payload;
      ended = true;
      res.headersSent = true;
      return res;
    },
    end() {
      ended = true;
      res.headersSent = true;
      return res;
    },
  };

  return {
    res,
    get statusCode() {
      return statusCode;
    },
    get body() {
      return jsonBody;
    },
    get ended() {
      return ended;
    },
    header(name) {
      return headers.get(String(name).toLowerCase());
    },
  };
}

function makeReq({ method, path, url, headers = {}, body = "", ip = "198.51.100.10" }) {
  const rawBody = Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8");
  return {
    method,
    path,
    url: url || path,
    headers: Object.fromEntries(
      Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])
    ),
    rawBody,
    ip,
  };
}

function createLoggerSpy() {
  const entries = [];
  return {
    entries,
    info(msg, meta) {
      entries.push({ level: "info", msg, meta });
    },
    warn(msg, meta) {
      entries.push({ level: "warn", msg, meta });
    },
    error(msg, meta) {
      entries.push({ level: "error", msg, meta });
    },
  };
}

function createMockAdminAuth(getNowMs) {
  const users = new Map([
    [
      ALICE_UID,
      {
        uid: ALICE_UID,
        email: ALICE_EMAIL,
        displayName: "Alice Verified",
        emailVerified: true,
        disabled: false,
        mobileNumber: "+919876543210", // must never leak in /agent/v1/me
      },
    ],
    [
      BOB_UID,
      {
        uid: BOB_UID,
        email: BOB_EMAIL,
        displayName: "Bob Verified",
        emailVerified: true,
        disabled: false,
        mobileNumber: "+919111222333",
      },
    ],
  ]);
  const tokens = new Map();
  let getUserError = null;
  const verifyCalls = [];

  return {
    users,
    tokens,
    verifyCalls,
    setGetUserError(err) {
      getUserError = err;
    },
    async verifyIdToken(idToken, checkRevoked) {
      verifyCalls.push({ checkRevoked });
      assert.equal(checkRevoked, true, "verifyIdToken must pass checkRevoked=true");
      const entry = tokens.get(idToken);
      if (!entry) {
        const err = new Error("invalid id token");
        err.code = "auth/id-token-revoked";
        throw err;
      }
      return {
        ...entry,
        ...(entry.auth_time === undefined
          ? { auth_time: Math.floor(getNowMs() / 1000) - 60 }
          : {}),
      };
    },
    async getUser(uid) {
      if (getUserError) throw getUserError;
      const user = users.get(uid);
      if (!user) {
        const err = new Error("user not found");
        err.code = "auth/user-not-found";
        throw err;
      }
      return user;
    },
  };
}

function makeApprovePayload(overrides = {}) {
  const verifier = oauth.generateCodeVerifier();
  const challenge = oauth.createCodeChallenge(verifier);
  const state = oauth.generateState();
  return {
    verifier,
    challenge,
    state,
    payload: {
      client_id: TEST_CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      response_type: "code",
      scope: ["events:read", "reminders:read"],
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
      decision: "approve",
      ...overrides,
    },
  };
}

function formEncode(obj) {
  return Object.entries(obj)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");
}

function assertNoSensitiveValuesInLogs(logger, secrets) {
  const serialized = JSON.stringify(logger.entries);
  for (const s of secrets) {
    if (typeof s === "string" && s.length > 0) {
      assert.equal(serialized.includes(s), false, "sensitive value leaked into logger");
    }
  }
}

async function seedClients() {
  await db.collection(OAUTH_CLIENTS_COLLECTION).doc(TEST_CLIENT_ID).set({
    clientId: TEST_CLIENT_ID,
    clientType: "public_native",
    enabled: true,
    allowedRedirectPaths: ["/callback"],
    allowedScopes: ["events:read", "reminders:read"],
    displayName: "EventFlow Local AI Agent",
  });
  trackRef(db.collection(OAUTH_CLIENTS_COLLECTION).doc(TEST_CLIENT_ID));

  await db.collection(OAUTH_CLIENTS_COLLECTION).doc(DISABLED_CLIENT_ID).set({
    clientId: DISABLED_CLIENT_ID,
    clientType: "public_native",
    enabled: false,
    allowedRedirectPaths: ["/callback"],
    allowedScopes: ["events:read"],
  });
  trackRef(db.collection(OAUTH_CLIENTS_COLLECTION).doc(DISABLED_CLIENT_ID));

  await db.collection(OAUTH_CLIENTS_COLLECTION).doc(SECRET_CLIENT_ID).set({
    clientId: SECRET_CLIENT_ID,
    clientType: "public_native",
    enabled: true,
    allowedRedirectPaths: ["/callback"],
    allowedScopes: ["events:read"],
    clientSecret: "forbidden-secret",
  });
  trackRef(db.collection(OAUTH_CLIENTS_COLLECTION).doc(SECRET_CLIENT_ID));
}

async function clearTestGeneratedDocs() {
  const [auditSnap, rlSnap] = await Promise.all([
    db.collection(AGENT_AUDIT_LOGS_COLLECTION).get(),
    db.collection(OAUTH_RATE_LIMITS_COLLECTION).get(),
  ]);
  const batch = db.batch();
  for (const docSnap of auditSnap.docs) {
    if (!baselineAuditIds.has(docSnap.id)) batch.delete(docSnap.ref);
  }
  for (const docSnap of rlSnap.docs) {
    if (!baselineRateLimitIds.has(docSnap.id)) batch.delete(docSnap.ref);
  }
  for (const docPath of trackedRefs) {
    if (!docPath.startsWith(`${OAUTH_CLIENTS_COLLECTION}/`)) {
      batch.delete(db.doc(docPath));
    }
  }
  await batch.commit();
  for (const docPath of [...trackedRefs]) {
    if (!docPath.startsWith(`${OAUTH_CLIENTS_COLLECTION}/`)) {
      trackedRefs.delete(docPath);
    }
  }
}

test.before(async () => {
  assert.ok(
    process.env.FIRESTORE_EMULATOR_HOST,
    "FIRESTORE_EMULATOR_HOST must be set (run via firebase emulators:exec --project demo-eventflow)"
  );
  app = initializeApp({ projectId: PROJECT_ID }, `agent-api-test-${Date.now()}`);
  db = getFirestore(app);

  const [auditSnap, rlSnap] = await Promise.all([
    db.collection(AGENT_AUDIT_LOGS_COLLECTION).get(),
    db.collection(OAUTH_RATE_LIMITS_COLLECTION).get(),
  ]);
  baselineAuditIds = new Set(auditSnap.docs.map((d) => d.id));
  baselineRateLimitIds = new Set(rlSnap.docs.map((d) => d.id));

  await seedClients();
});

test.afterEach(async () => {
  await clearTestGeneratedDocs();
});

test.after(async () => {
  if (db) {
    await clearTestGeneratedDocs();
    const batch = db.batch();
    for (const docPath of trackedRefs) {
      batch.delete(db.doc(docPath));
    }
    await batch.commit();
  }
  if (app) {
    await deleteApp(app);
  }
});

// Helper to run approve -> returns { code, state, verifier, challenge, res }
async function runApprove(handler, adminAuth, overrides = {}, headers = {}, ip = "198.51.100.10") {
  const { verifier, challenge, state, payload } = makeApprovePayload(overrides);
  const res = createMockRes();
  await handler(
    makeReq({
      method: "POST",
      path: "/agent/oauth/approve",
      headers: {
        origin: ALLOWED_ORIGIN,
        "content-type": "application/json",
        authorization: "Bearer valid_alice_id_token",
        ...headers,
      },
      body: JSON.stringify(payload),
      ip,
    }),
    res.res
  );
  let code = null;
  if (res.statusCode === 200 && res.body?.redirectUrl) {
    const parsed = new URL(res.body.redirectUrl);
    code = parsed.searchParams.get("code");
    if (code) {
      trackRef(db.collection(OAUTH_AUTH_CODES_COLLECTION).doc(oauth.sha256Hex(code)));
    }
  }
  return { res, code, state, verifier, challenge, payload };
}

function makeFreshContext(origin = ALLOWED_ORIGIN) {
  let now = BASE_TIME_MS;
  const adminAuth = createMockAdminAuth(() => now);
  adminAuth.tokens.set("valid_alice_id_token", {
    uid: ALICE_UID,
    email: ALICE_EMAIL,
    email_verified: true,
  });
  adminAuth.tokens.set("valid_bob_id_token", {
    uid: BOB_UID,
    email: BOB_EMAIL,
    email_verified: true,
  });
  adminAuth.tokens.set("unverified_token", {
    uid: ALICE_UID,
    email: ALICE_EMAIL,
    email_verified: false,
  });
  adminAuth.tokens.set("stale_auth_token", {
    uid: ALICE_UID,
    email: ALICE_EMAIL,
    email_verified: true,
    auth_time: Math.floor(now / 1000) - 901,
  });
  adminAuth.tokens.set("future_auth_token", {
    uid: ALICE_UID,
    email: ALICE_EMAIL,
    email_verified: true,
    auth_time: Math.floor(now / 1000) + 120,
  });
  adminAuth.tokens.set("missing_auth_time_token", {
    uid: ALICE_UID,
    email: ALICE_EMAIL,
    email_verified: true,
    auth_time: null,
  });
  const logger = createLoggerSpy();
  const handler = createAgentApiHandler({
    adminAuth,
    db,
    allowedOrigin: origin,
    clock: () => now,
    logger,
  });
  return {
    adminAuth,
    logger,
    handler,
    advanceMs(ms) {
      now += ms;
    },
    getNow() {
      return now;
    },
  };
}

// ── A. Endpoint and Approval Tests ───────────────────────────────────────────

test("approve: CORS origin checks and missing origin configuration fail closed", async () => {
  const unconfigured = makeFreshContext(null);
  const res503 = createMockRes();
  await unconfigured.handler(
    makeReq({
      method: "POST",
      path: "/agent/oauth/approve",
      headers: { origin: ALLOWED_ORIGIN, "content-type": "application/json" },
      body: JSON.stringify(makeApprovePayload().payload),
    }),
    res503.res
  );
  assert.equal(res503.statusCode, 503);
  assert.equal(res503.header("vary"), "Origin");

  const ctx = makeFreshContext();

  // OPTIONS preflight accepted for exact origin, rejected for unexpected origin
  const optOk = createMockRes();
  await ctx.handler(
    makeReq({
      method: "OPTIONS",
      path: "/agent/oauth/approve",
      headers: { origin: ALLOWED_ORIGIN },
    }),
    optOk.res
  );
  assert.equal(optOk.statusCode, 204);
  assert.equal(optOk.header("access-control-allow-origin"), ALLOWED_ORIGIN);
  assert.equal(optOk.header("vary"), "Origin");

  const optBad = createMockRes();
  await ctx.handler(
    makeReq({
      method: "OPTIONS",
      path: "/agent/oauth/approve",
      headers: { origin: "https://evil.example.test" },
    }),
    optBad.res
  );
  assert.equal(optBad.statusCode, 403);
  assert.equal(optBad.header("access-control-allow-origin"), undefined);

  // Unexpected and missing Origin rejected on POST
  const badOrigin = await runApprove(ctx.handler, ctx.adminAuth, {}, { origin: "https://evil.example.test" });
  assert.equal(badOrigin.res.statusCode, 403);
  const missingOrigin = await runApprove(ctx.handler, ctx.adminAuth, {}, { origin: "" });
  assert.equal(missingOrigin.res.statusCode, 403);
});

test("approve: enforces Firebase verification, email_verified, recent auth_time, and protocol validations", async () => {
  const ctx = makeFreshContext();

  // Missing / invalid / revoked token
  assert.equal((await runApprove(ctx.handler, ctx.adminAuth, {}, { authorization: "" })).res.statusCode, 401);
  assert.equal(
    (await runApprove(ctx.handler, ctx.adminAuth, {}, { authorization: "Bearer bad_tok" })).res.statusCode,
    401
  );

  // Unverified email rejected
  const unverified = await runApprove(ctx.handler, ctx.adminAuth, {}, { authorization: "Bearer unverified_token" });
  assert.equal(unverified.res.statusCode, 403);
  assert.equal(unverified.res.body.error, "email_not_verified");

  // Missing / future / stale auth_time rejected
  assert.equal(
    (await runApprove(ctx.handler, ctx.adminAuth, {}, { authorization: "Bearer missing_auth_time_token" })).res.statusCode,
    401
  );
  assert.equal(
    (await runApprove(ctx.handler, ctx.adminAuth, {}, { authorization: "Bearer future_auth_token" })).res.statusCode,
    401
  );
  const stale = await runApprove(ctx.handler, ctx.adminAuth, {}, { authorization: "Bearer stale_auth_token" });
  assert.equal(stale.res.statusCode, 401);
  assert.equal(stale.res.body.error, "recent_login_required");

  // Protocol & client validation failures
  assert.equal((await runApprove(ctx.handler, ctx.adminAuth, { client_id: "unknown-client" })).res.statusCode, 403);
  assert.equal((await runApprove(ctx.handler, ctx.adminAuth, { client_id: DISABLED_CLIENT_ID })).res.statusCode, 403);
  assert.equal((await runApprove(ctx.handler, ctx.adminAuth, { client_id: SECRET_CLIENT_ID })).res.statusCode, 403);
  assert.equal((await runApprove(ctx.handler, ctx.adminAuth, { redirect_uri: "http://localhost:49152/callback" })).res.statusCode, 403);
  assert.equal((await runApprove(ctx.handler, ctx.adminAuth, { state: "short" })).res.statusCode, 400);
  assert.equal((await runApprove(ctx.handler, ctx.adminAuth, { code_challenge: "bad" })).res.statusCode, 400);
  assert.equal((await runApprove(ctx.handler, ctx.adminAuth, { code_challenge_method: "plain" })).res.statusCode, 400);
  assert.equal((await runApprove(ctx.handler, ctx.adminAuth, { scope: ["events:create"] })).res.statusCode, 400);
  assert.equal((await runApprove(ctx.handler, ctx.adminAuth, { userId: "spoof" })).res.statusCode, 400);

  // Duplicate top-level JSON key rejected
  const dupRes = createMockRes();
  const basePayload = makeApprovePayload().payload;
  const dupJson = `{"decision":"deny",${JSON.stringify(basePayload).slice(1)}`;
  await ctx.handler(
    makeReq({
      method: "POST",
      path: "/agent/oauth/approve",
      headers: {
        origin: ALLOWED_ORIGIN,
        "content-type": "application/json",
        authorization: "Bearer valid_alice_id_token",
      },
      body: dupJson,
    }),
    dupRes.res
  );
  assert.equal(dupRes.statusCode, 400);
});

test("approve: valid approval stores hashed code only and denial skips auth without issuing code", async () => {
  const ctx = makeFreshContext();

  const approved = await runApprove(ctx.handler, ctx.adminAuth);
  assert.equal(approved.res.statusCode, 200);
  assert.equal(approved.res.header("cache-control"), "no-store");
  assert.equal(approved.res.header("pragma"), "no-cache");
  assert.ok(approved.code && oauth.validateAuthorizationCode(approved.code));

  const redirect = new URL(approved.res.body.redirectUrl);
  assert.equal(`${redirect.origin}${redirect.pathname}`, REDIRECT_URI);
  assert.equal(redirect.searchParams.get("state"), approved.state);

  const codeHash = oauth.sha256Hex(approved.code);
  const stored = (await db.collection(OAUTH_AUTH_CODES_COLLECTION).doc(codeHash).get()).data();
  assert.ok(stored);
  assert.equal(stored.uid, ALICE_UID);
  assert.equal(stored.used, false);
  assert.equal(stored.redirectUri, REDIRECT_URI);
  assert.equal(JSON.stringify(stored).includes(approved.code), false);

  // Denial requires no Firebase ID token and creates no auth code
  const denied = await runApprove(
    ctx.handler,
    ctx.adminAuth,
    { decision: "deny" },
    { authorization: "" }
  );
  assert.equal(denied.res.statusCode, 200);
  const denyUrl = new URL(denied.res.body.redirectUrl);
  assert.equal(`${denyUrl.origin}${denyUrl.pathname}`, REDIRECT_URI);
  assert.equal(denyUrl.searchParams.get("error"), "access_denied");
  assert.equal(denyUrl.searchParams.get("state"), denied.state);
  assert.equal(denyUrl.searchParams.get("code"), null);

  assertNoSensitiveValuesInLogs(ctx.logger, [
    approved.code,
    approved.verifier,
    approved.challenge,
    approved.state,
    "valid_alice_id_token",
    ALICE_EMAIL,
  ]);
});

// ── B. Token Exchange Tests ──────────────────────────────────────────────────

test("token: exchanges code atomically, preserves code on wrong PKCE verifier, and rejects replay/invalid inputs", async () => {
  const ctx = makeFreshContext();
  const approved = await runApprove(ctx.handler, ctx.adminAuth);
  assert.equal(approved.res.statusCode, 200);

  // Wrong PKCE verifier -> uniform invalid_grant AND valid code stays unconsumed
  const wrongVerifier = oauth.generateCodeVerifier();
  const wrongRes = createMockRes();
  await ctx.handler(
    makeReq({
      method: "POST",
      path: "/agent/oauth/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formEncode({
        grant_type: "authorization_code",
        code: approved.code,
        code_verifier: wrongVerifier,
        redirect_uri: REDIRECT_URI,
        client_id: TEST_CLIENT_ID,
      }),
    }),
    wrongRes.res
  );
  assert.equal(wrongRes.statusCode, 400);
  assert.deepEqual(wrongRes.body, {
    error: "invalid_grant",
    error_description: "Authorization code is invalid or expired.",
  });

  // Subsequent correct verifier succeeds!
  const okRes = createMockRes();
  await ctx.handler(
    makeReq({
      method: "POST",
      path: "/agent/oauth/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formEncode({
        grant_type: "authorization_code",
        code: approved.code,
        code_verifier: approved.verifier,
        redirect_uri: REDIRECT_URI,
        client_id: TEST_CLIENT_ID,
      }),
    }),
    okRes.res
  );
  assert.equal(okRes.statusCode, 200);
  assert.equal(okRes.header("cache-control"), "no-store");
  assert.equal(okRes.header("pragma"), "no-cache");
  assert.ok(oauth.validateAccessToken(okRes.body.access_token));
  assert.equal(okRes.body.token_type, "Bearer");
  assert.equal(okRes.body.expires_in, 900);
  assert.equal(okRes.body.scope, "events:read reminders:read");
  assert.equal("refresh_token" in okRes.body, false);

  const tokenHash = oauth.sha256Hex(okRes.body.access_token);
  trackRef(db.collection(AGENT_ACCESS_TOKENS_COLLECTION).doc(tokenHash));
  const tokenDoc = (await db.collection(AGENT_ACCESS_TOKENS_COLLECTION).doc(tokenHash).get()).data();
  assert.ok(tokenDoc);
  assert.equal(tokenDoc.uid, ALICE_UID);
  assert.equal(tokenDoc.revoked, false);
  assert.equal(JSON.stringify(tokenDoc).includes(okRes.body.access_token), false);

  // Reused code rejected
  const reuseRes = createMockRes();
  await ctx.handler(
    makeReq({
      method: "POST",
      path: "/agent/oauth/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formEncode({
        grant_type: "authorization_code",
        code: approved.code,
        code_verifier: approved.verifier,
        redirect_uri: REDIRECT_URI,
        client_id: TEST_CLIENT_ID,
      }),
    }),
    reuseRes.res
  );
  assert.equal(reuseRes.statusCode, 400);
  assert.equal(reuseRes.body.error, "invalid_grant");

  // Unsupported grant type, duplicate form param, malformed verifier, missing code
  const badGrant = createMockRes();
  await ctx.handler(
    makeReq({
      method: "POST",
      path: "/agent/oauth/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formEncode({ grant_type: "refresh_token", code: approved.code, code_verifier: approved.verifier, redirect_uri: REDIRECT_URI, client_id: TEST_CLIENT_ID }),
    }),
    badGrant.res
  );
  assert.equal(badGrant.statusCode, 400);
  assert.equal(badGrant.body.error, "unsupported_grant_type");

  const dupParam = createMockRes();
  await ctx.handler(
    makeReq({
      method: "POST",
      path: "/agent/oauth/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `grant_type=authorization_code&code=${approved.code}&code=${approved.code}&code_verifier=${approved.verifier}&redirect_uri=${encodeURIComponent(REDIRECT_URI)}&client_id=${TEST_CLIENT_ID}`,
    }),
    dupParam.res
  );
  assert.equal(dupParam.statusCode, 400);

  // Expired code, wrong client, wrong redirect URI, missing code
  const approved2 = await runApprove(ctx.handler, ctx.adminAuth);
  const wrongClient = createMockRes();
  await ctx.handler(
    makeReq({
      method: "POST",
      path: "/agent/oauth/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formEncode({
        grant_type: "authorization_code",
        code: approved2.code,
        code_verifier: approved2.verifier,
        redirect_uri: REDIRECT_URI,
        client_id: DISABLED_CLIENT_ID,
      }),
    }),
    wrongClient.res
  );
  assert.equal(wrongClient.statusCode, 400);
  assert.equal(wrongClient.body.error, "invalid_grant");

  const wrongRedirect = createMockRes();
  await ctx.handler(
    makeReq({
      method: "POST",
      path: "/agent/oauth/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formEncode({
        grant_type: "authorization_code",
        code: approved2.code,
        code_verifier: approved2.verifier,
        redirect_uri: "http://127.0.0.1:49153/callback",
        client_id: TEST_CLIENT_ID,
      }),
    }),
    wrongRedirect.res
  );
  assert.equal(wrongRedirect.statusCode, 400);
  assert.equal(wrongRedirect.body.error, "invalid_grant");

  const badVerifier = createMockRes();
  await ctx.handler(
    makeReq({
      method: "POST",
      path: "/agent/oauth/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formEncode({
        grant_type: "authorization_code",
        code: approved2.code,
        code_verifier: "too-short",
        redirect_uri: REDIRECT_URI,
        client_id: TEST_CLIENT_ID,
      }),
    }),
    badVerifier.res
  );
  assert.equal(badVerifier.statusCode, 400);

  const missingCode = createMockRes();
  await ctx.handler(
    makeReq({
      method: "POST",
      path: "/agent/oauth/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formEncode({
        grant_type: "authorization_code",
        code_verifier: approved2.verifier,
        redirect_uri: REDIRECT_URI,
        client_id: TEST_CLIENT_ID,
      }),
    }),
    missingCode.res
  );
  assert.equal(missingCode.statusCode, 400);

  ctx.advanceMs(61 * 1000);
  const expiredRes = createMockRes();
  await ctx.handler(
    makeReq({
      method: "POST",
      path: "/agent/oauth/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formEncode({
        grant_type: "authorization_code",
        code: approved2.code,
        code_verifier: approved2.verifier,
        redirect_uri: REDIRECT_URI,
        client_id: TEST_CLIENT_ID,
      }),
    }),
    expiredRes.res
  );
  assert.equal(expiredRes.statusCode, 400);
  assert.equal(expiredRes.body.error, "invalid_grant");

  assertNoSensitiveValuesInLogs(ctx.logger, [
    approved.code,
    approved.verifier,
    approved2.code,
    approved2.verifier,
    okRes.body.access_token,
    wrongVerifier,
  ]);
});

test("token: concurrent redemptions of the same valid code issue exactly one access token", async () => {
  const ctx = makeFreshContext();
  const approved = await runApprove(ctx.handler, ctx.adminAuth);
  assert.equal(approved.res.statusCode, 200);

  const body = formEncode({
    grant_type: "authorization_code",
    code: approved.code,
    code_verifier: approved.verifier,
    redirect_uri: REDIRECT_URI,
    client_id: TEST_CLIENT_ID,
  });

  const responses = await Promise.all(
    Array.from({ length: 5 }, async () => {
      const r = createMockRes();
      await ctx.handler(
        makeReq({
          method: "POST",
          path: "/agent/oauth/token",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body,
        }),
        r.res
      );
      return r;
    })
  );

  const successes = responses.filter((r) => r.statusCode === 200);
  const failures = responses.filter((r) => r.statusCode === 400 && r.body?.error === "invalid_grant");
  assert.equal(successes.length, 1, "exactly one concurrent exchange must succeed");
  assert.equal(failures.length, 4, "all other concurrent exchanges must fail with invalid_grant");

  trackRef(db.collection(AGENT_ACCESS_TOKENS_COLLECTION).doc(oauth.sha256Hex(successes[0].body.access_token)));
});

// ── C & D. Revocation and /agent/v1/me Tests ─────────────────────────────────

test("revoke and /agent/v1/me: enforces token lifecycle, safe profile, and immediate revocation", async () => {
  const ctx = makeFreshContext();
  const approved = await runApprove(ctx.handler, ctx.adminAuth);
  const tokenRes = createMockRes();
  await ctx.handler(
    makeReq({
      method: "POST",
      path: "/agent/oauth/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formEncode({
        grant_type: "authorization_code",
        code: approved.code,
        code_verifier: approved.verifier,
        redirect_uri: REDIRECT_URI,
        client_id: TEST_CLIENT_ID,
      }),
    }),
    tokenRes.res
  );
  assert.equal(tokenRes.statusCode, 200);
  const accessToken = tokenRes.body.access_token;
  trackRef(db.collection(AGENT_ACCESS_TOKENS_COLLECTION).doc(oauth.sha256Hex(accessToken)));

  // Valid /agent/v1/me
  const meOk = createMockRes();
  await ctx.handler(
    makeReq({
      method: "GET",
      path: "/agent/v1/me",
      headers: { authorization: `Bearer ${accessToken}` },
    }),
    meOk.res
  );
  assert.equal(meOk.statusCode, 200);
  assert.equal(meOk.header("cache-control"), "no-store");
  assert.deepEqual(Object.keys(meOk.body).sort(), [
    "displayName",
    "email",
    "scopes",
    "tokenExpiresAt",
    "uid",
  ]);
  assert.equal(meOk.body.uid, ALICE_UID);
  assert.equal(meOk.body.email, ALICE_EMAIL);
  assert.deepEqual(meOk.body.scopes, ["events:read", "reminders:read"]);
  assert.equal(JSON.stringify(meOk.body).includes("9876543210"), false);

  // Query param uid/userId rejected
  const meQuery = createMockRes();
  await ctx.handler(
    makeReq({
      method: "GET",
      path: "/agent/v1/me",
      url: "/agent/v1/me?userId=bob",
      headers: { authorization: `Bearer ${accessToken}` },
    }),
    meQuery.res
  );
  assert.equal(meQuery.statusCode, 400);

  // Missing / malformed token rejected
  const meMissing = createMockRes();
  await ctx.handler(makeReq({ method: "GET", path: "/agent/v1/me" }), meMissing.res);
  assert.equal(meMissing.statusCode, 401);

  const meBad = createMockRes();
  await ctx.handler(
    makeReq({ method: "GET", path: "/agent/v1/me", headers: { authorization: "Bearer not_a_valid_token" } }),
    meBad.res
  );
  assert.equal(meBad.statusCode, 401);

  // Disabled Firebase user rejected, then unknown user rejected
  ctx.adminAuth.users.set(ALICE_UID, { ...ctx.adminAuth.users.get(ALICE_UID), disabled: true });
  const meDisabled = createMockRes();
  await ctx.handler(
    makeReq({ method: "GET", path: "/agent/v1/me", headers: { authorization: `Bearer ${accessToken}` } }),
    meDisabled.res
  );
  assert.equal(meDisabled.statusCode, 401);

  ctx.adminAuth.users.delete(ALICE_UID);
  const meUnknownUser = createMockRes();
  await ctx.handler(
    makeReq({ method: "GET", path: "/agent/v1/me", headers: { authorization: `Bearer ${accessToken}` } }),
    meUnknownUser.res
  );
  assert.equal(meUnknownUser.statusCode, 401);

  // Restore user, disable client temporarily -> rejected
  ctx.adminAuth.users.set(ALICE_UID, {
    uid: ALICE_UID,
    email: ALICE_EMAIL,
    displayName: "Alice Verified",
    emailVerified: true,
    disabled: false,
  });
  await db.collection(OAUTH_CLIENTS_COLLECTION).doc(TEST_CLIENT_ID).update({ enabled: false });
  const meClientOff = createMockRes();
  await ctx.handler(
    makeReq({ method: "GET", path: "/agent/v1/me", headers: { authorization: `Bearer ${accessToken}` } }),
    meClientOff.res
  );
  assert.equal(meClientOff.statusCode, 401);
  await db.collection(OAUTH_CLIENTS_COLLECTION).doc(TEST_CLIENT_ID).update({ enabled: true });

  // Revoke malformed -> 400; unknown well-formed -> 200; valid -> 200; repeat -> 200
  const revBad = createMockRes();
  await ctx.handler(
    makeReq({
      method: "POST",
      path: "/agent/oauth/revoke",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "token=bad",
    }),
    revBad.res
  );
  assert.equal(revBad.statusCode, 400);

  const revUnknown = createMockRes();
  await ctx.handler(
    makeReq({
      method: "POST",
      path: "/agent/oauth/revoke",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formEncode({ token: oauth.generateAccessToken() }),
    }),
    revUnknown.res
  );
  assert.equal(revUnknown.statusCode, 200);
  assert.deepEqual(revUnknown.body, { revoked: true });

  const revOk = createMockRes();
  await ctx.handler(
    makeReq({
      method: "POST",
      path: "/agent/oauth/revoke",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formEncode({ token: accessToken }),
    }),
    revOk.res
  );
  assert.equal(revOk.statusCode, 200);
  assert.deepEqual(revOk.body, { revoked: true });

  const revRepeat = createMockRes();
  await ctx.handler(
    makeReq({
      method: "POST",
      path: "/agent/oauth/revoke",
      headers: { authorization: `Bearer ${accessToken}` },
    }),
    revRepeat.res
  );
  assert.equal(revRepeat.statusCode, 200);

  // Immediately denied on next /agent/v1/me
  const meRevoked = createMockRes();
  await ctx.handler(
    makeReq({ method: "GET", path: "/agent/v1/me", headers: { authorization: `Bearer ${accessToken}` } }),
    meRevoked.res
  );
  assert.equal(meRevoked.statusCode, 401);

  // Expired token also denied
  const approved2 = await runApprove(ctx.handler, ctx.adminAuth);
  const tokenRes2 = createMockRes();
  await ctx.handler(
    makeReq({
      method: "POST",
      path: "/agent/oauth/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formEncode({
        grant_type: "authorization_code",
        code: approved2.code,
        code_verifier: approved2.verifier,
        redirect_uri: REDIRECT_URI,
        client_id: TEST_CLIENT_ID,
      }),
    }),
    tokenRes2.res
  );
  const token2 = tokenRes2.body.access_token;
  trackRef(db.collection(AGENT_ACCESS_TOKENS_COLLECTION).doc(oauth.sha256Hex(token2)));
  ctx.advanceMs(901 * 1000);
  const meExpired = createMockRes();
  await ctx.handler(
    makeReq({ method: "GET", path: "/agent/v1/me", headers: { authorization: `Bearer ${token2}` } }),
    meExpired.res
  );
  assert.equal(meExpired.statusCode, 401);

  assertNoSensitiveValuesInLogs(ctx.logger, [accessToken, token2, approved.code, approved2.code]);
});

// ── E. Rate Limits, Raw IP Absence, Fail-Closed Storage, HTTP Validation ─────

test("rate limits, HTTP validation, and fail-closed storage behavior", async () => {
  const ctx = makeFreshContext();
  const testIp = "203.0.113.77";

  // Exhaust tokenCode limit (max 5) using repeated wrong verifiers — confirms atomic counter
  const approved = await runApprove(ctx.handler, ctx.adminAuth, {}, {}, testIp);
  for (let i = 0; i < RATE_LIMITS.tokenCode.max; i++) {
    const r = createMockRes();
    await ctx.handler(
      makeReq({
        method: "POST",
        path: "/agent/oauth/token",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: formEncode({
          grant_type: "authorization_code",
          code: approved.code,
          code_verifier: oauth.generateCodeVerifier(),
          redirect_uri: REDIRECT_URI,
          client_id: TEST_CLIENT_ID,
        }),
        ip: testIp,
      }),
      r.res
    );
    assert.equal(r.statusCode, 400);
  }
  const blocked = createMockRes();
  await ctx.handler(
    makeReq({
      method: "POST",
      path: "/agent/oauth/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formEncode({
        grant_type: "authorization_code",
        code: approved.code,
        code_verifier: approved.verifier,
        redirect_uri: REDIRECT_URI,
        client_id: TEST_CLIENT_ID,
      }),
      ip: testIp,
    }),
    blocked.res
  );
  assert.equal(blocked.statusCode, 429);
  assert.ok(Number(blocked.header("retry-after")) >= 1);

  // Confirm rate-limit docs never contain raw IP or raw code
  const rlSnap = await db.collection(OAUTH_RATE_LIMITS_COLLECTION).get();
  for (const docSnap of rlSnap.docs) {
    if (baselineRateLimitIds.has(docSnap.id)) continue;
    assert.equal(docSnap.id.includes(testIp), false);
    assert.equal(JSON.stringify(docSnap.data()).includes(testIp), false);
    assert.equal(JSON.stringify(docSnap.data()).includes(approved.code), false);
  }

  // Oversized body (>4 KB) -> 413; wrong method -> 405; unknown route -> 404; browser Origin on token -> 403
  const bigRes = createMockRes();
  await ctx.handler(
    makeReq({
      method: "POST",
      path: "/agent/oauth/approve",
      headers: { origin: ALLOWED_ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ pad: "x".repeat(4200) }),
    }),
    bigRes.res
  );
  assert.equal(bigRes.statusCode, 413);

  const methodRes = createMockRes();
  await ctx.handler(makeReq({ method: "GET", path: "/agent/oauth/token" }), methodRes.res);
  assert.equal(methodRes.statusCode, 405);

  const notFoundRes = createMockRes();
  await ctx.handler(makeReq({ method: "GET", path: "/agent/v1/unknown" }), notFoundRes.res);
  assert.equal(notFoundRes.statusCode, 404);

  const extraSegmentRes = createMockRes();
  await ctx.handler(makeReq({ method: "GET", path: "/agent/v1/events/evt1/extra" }), extraSegmentRes.res);
  assert.equal(extraSegmentRes.statusCode, 404);

  const originOnToken = createMockRes();
  await ctx.handler(
    makeReq({
      method: "POST",
      path: "/agent/oauth/token",
      headers: { origin: ALLOWED_ORIGIN, "content-type": "application/x-www-form-urlencoded" },
      body: "grant_type=authorization_code",
    }),
    originOnToken.res
  );
  assert.equal(originOnToken.statusCode, 403);

  // Fail closed when Firestore rate-limit transaction fails
  const brokenDb = {
    collection() {
      return {
        doc() {
          return {};
        },
        async add() {},
      };
    },
    async runTransaction() {
      throw new Error("simulated firestore outage");
    },
  };
  const brokenHandler = createAgentApiHandler({
    adminAuth: ctx.adminAuth,
    db: brokenDb,
    allowedOrigin: ALLOWED_ORIGIN,
    logger: createLoggerSpy(),
  });
  const outageRes = createMockRes();
  await brokenHandler(
    makeReq({
      method: "POST",
      path: "/agent/oauth/revoke",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formEncode({ token: oauth.generateAccessToken() }),
    }),
    outageRes.res
  );
  assert.equal(outageRes.statusCode, 503);
  assert.equal(JSON.stringify(outageRes.body).includes("simulated firestore outage"), false);
  assert.equal(JSON.stringify(outageRes.body).includes("stack"), false);
});

// ── F. Read-Only Events & Reminders Agent API (Stage A5.2.5) ─────────────────

async function issueAccessToken(ctx, { idToken = "valid_alice_id_token", scope = ["events:read", "reminders:read"], ip = "198.51.100.20" } = {}) {
  const approved = await runApprove(
    ctx.handler,
    ctx.adminAuth,
    { scope },
    { authorization: `Bearer ${idToken}` },
    ip
  );
  assert.equal(approved.res.statusCode, 200);

  const tokenRes = createMockRes();
  await ctx.handler(
    makeReq({
      method: "POST",
      path: "/agent/oauth/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formEncode({
        grant_type: "authorization_code",
        code: approved.code,
        code_verifier: approved.verifier,
        redirect_uri: REDIRECT_URI,
        client_id: TEST_CLIENT_ID,
      }),
      ip,
    }),
    tokenRes.res
  );
  assert.equal(tokenRes.statusCode, 200);
  const accessToken = tokenRes.body.access_token;
  trackRef(db.collection(AGENT_ACCESS_TOKENS_COLLECTION).doc(oauth.sha256Hex(accessToken)));
  return accessToken;
}

async function seedEventsAndReminders() {
  const ts = Timestamp.fromDate(new Date("2027-01-10T04:30:00.000Z"));
  const eventDocs = {
    a525_evt_a1: {
      userId: ALICE_UID,
      title: "Alice Event 1",
      date: ts,
      startTime: "10:00",
      endTime: "11:00",
      description: "First Alice event",
      notes: "Notes 1",
      personName: "Alice",
      category: "work",
      eventDateTimeUTC: ts,
      reminderStatus: "whatsapp_sent",
      whatsappSentAt: ts,
      createdAt: ts,
      updatedAt: ts,
      mobileNumber: "+919876543210",
      personEmail: "alice.contact@example.test",
      email: "legacy.alice@example.test",
      internalSecret: "do_not_expose_event_secret",
    },
    a525_evt_a2: {
      userId: ALICE_UID,
      title: "Alice Event 2",
      date: ts,
      startTime: "12:00",
      category: "meeting",
      mobileNumber: "+919876543211",
      // intentionally omit createdAt/eventDateTimeUTC to test legacy compatibility
    },
    a525_evt_a3: {
      userId: ALICE_UID,
      title: "Alice Event 3",
      date: ts,
      startTime: "15:00",
      category: "personal",
      createdAt: ts,
      updatedAt: ts,
    },
    a525_evt_b1: {
      userId: BOB_UID,
      title: "Bob Private Event",
      date: ts,
      startTime: "09:00",
      category: "work",
      mobileNumber: "+919111222333",
      personEmail: "bob.contact@example.test",
    },
    a525_evt_orphan: {
      title: "No Owner Event",
      date: ts,
      startTime: "08:00",
    },
  };

  for (const [id, data] of Object.entries(eventDocs)) {
    const ref = db.collection(EVENTS_COLLECTION).doc(id);
    await ref.set(data);
    trackRef(ref);
  }

  const reminderDocs = {
    a525_rem_a1: {
      eventId: "a525_evt_a1",
      userId: ALICE_UID,
      eventTitle: "Alice Event 1",
      eventDate: ts,
      eventTime: "10:00",
      whatsappStatus: "sent",
      whatsappReadStatus: "delivered",
      whatsappSentAt: ts,
      whatsappStatusUpdatedAt: ts,
      voiceCallStatus: "pending",
      createdAt: ts,
      mobileNumber: "+919876543210",
      whatsappInstanceId: "1101234567",
      whatsappDispatchMode: "custom",
      whatsappMessageId: "MSG_PROVIDER_123",
      whatsappError: "raw green api secret error",
      whatsappErrorCode: "green_api_error",
      voiceCallSid: "CA0123456789abcdef0123456789abcdef",
      voiceCallError: "raw twilio error",
      voiceCallErrorCode: "twilio_error_20003",
      seenOnWebsite: true,
    },
    a525_rem_a2: {
      eventId: "a525_evt_a1",
      userId: ALICE_UID,
      eventTitle: "Alice Event 1 Followup",
      eventDate: ts,
      eventTime: "10:05",
      whatsappStatus: "failed",
      whatsappReadStatus: "failed",
      voiceCallStatus: "called",
      voiceCallAttemptAt: ts,
      createdAt: ts,
      mobileNumber: "+919876543210",
    },
    a525_rem_a3: {
      eventId: "a525_evt_a2",
      userId: ALICE_UID,
      eventTitle: "Alice Event 2",
      eventDate: ts,
      eventTime: "12:00",
      whatsappStatus: "sent",
      whatsappReadStatus: "read",
      voiceCallStatus: "skipped",
      createdAt: ts,
    },
    a525_rem_b1: {
      eventId: "a525_evt_b1",
      userId: BOB_UID,
      eventTitle: "Bob Reminder",
      whatsappStatus: "sent",
      voiceCallStatus: "pending",
      createdAt: ts,
    },
    a525_rem_foreign_on_alice_evt: {
      eventId: "a525_evt_a1",
      userId: BOB_UID,
      eventTitle: "Foreign Linked Reminder",
      whatsappStatus: "sent",
      voiceCallStatus: "pending",
      createdAt: ts,
    },
    a525_rem_orphan: {
      eventId: "a525_evt_a1",
      eventTitle: "Missing Owner Reminder",
      whatsappStatus: "sent",
      voiceCallStatus: "pending",
      createdAt: ts,
    },
  };

  for (const [id, data] of Object.entries(reminderDocs)) {
    const ref = db.collection(REMINDERS_COLLECTION).doc(id);
    await ref.set(data);
    trackRef(ref);
  }
}

test("events list & detail: enforces scope, cross-tenant isolation, pagination, cursor binding, and allowlist", async () => {
  const ctx = makeFreshContext();
  await seedEventsAndReminders();

  const aliceBoth = await issueAccessToken(ctx, { idToken: "valid_alice_id_token", scope: ["events:read", "reminders:read"], ip: "198.51.100.21" });
  const aliceEventsOnly = await issueAccessToken(ctx, { idToken: "valid_alice_id_token", scope: ["events:read"], ip: "198.51.100.22" });
  const aliceRemOnly = await issueAccessToken(ctx, { idToken: "valid_alice_id_token", scope: ["reminders:read"], ip: "198.51.100.23" });
  const bobBoth = await issueAccessToken(ctx, { idToken: "valid_bob_id_token", scope: ["events:read", "reminders:read"], ip: "198.51.100.24" });

  // Scope check: reminders:read-only token denied on events routes
  const deniedList = createMockRes();
  await ctx.handler(makeReq({ method: "GET", path: "/agent/v1/events", headers: { authorization: `Bearer ${aliceRemOnly}` } }), deniedList.res);
  assert.equal(deniedList.statusCode, 403);
  assert.equal(deniedList.body.error, "insufficient_scope");

  const deniedDetail = createMockRes();
  await ctx.handler(makeReq({ method: "GET", path: "/agent/v1/events/a525_evt_a1", headers: { authorization: `Bearer ${aliceRemOnly}` } }), deniedDetail.res);
  assert.equal(deniedDetail.statusCode, 403);
  assert.equal(deniedDetail.body.error, "insufficient_scope");

  // Default pagination returns strictly Alice's 3 events (no Bob, no missing-owner) & strips PII/secrets
  const allAlice = createMockRes();
  await ctx.handler(makeReq({ method: "GET", path: "/agent/v1/events", headers: { authorization: `Bearer ${aliceEventsOnly}` } }), allAlice.res);
  assert.equal(allAlice.statusCode, 200);
  assert.equal(allAlice.header("cache-control"), "no-store");
  assert.deepEqual(allAlice.body.data.map((e) => e.id), ["a525_evt_a1", "a525_evt_a2", "a525_evt_a3"]);
  assert.equal(allAlice.body.pagination.limit, 20);
  assert.equal(allAlice.body.pagination.hasMore, false);
  assert.equal(allAlice.body.pagination.nextCursor, null);
  const allSerialized = JSON.stringify(allAlice.body);
  for (const forbidden of ["9876543210", "alice.contact@example.test", "legacy.alice@example.test", "do_not_expose_event_secret", "Bob Private Event", "No Owner Event", "userId"]) {
    assert.equal(allSerialized.includes(forbidden), false, `unexpected field/value leaked: ${forbidden}`);
  }

  // Custom limit pagination (limit=2 -> page 1 has 2 + cursor, page 2 has 1 + null cursor)
  const page1 = createMockRes();
  await ctx.handler(makeReq({ method: "GET", path: "/agent/v1/events", url: "/agent/v1/events?limit=2", headers: { authorization: `Bearer ${aliceBoth}` } }), page1.res);
  assert.equal(page1.statusCode, 200);
  assert.deepEqual(page1.body.data.map((e) => e.id), ["a525_evt_a1", "a525_evt_a2"]);
  assert.equal(page1.body.pagination.hasMore, true);
  assert.ok(page1.body.pagination.nextCursor);

  const page2 = createMockRes();
  await ctx.handler(
    makeReq({
      method: "GET",
      path: "/agent/v1/events",
      url: `/agent/v1/events?limit=2&cursor=${encodeURIComponent(page1.body.pagination.nextCursor)}`,
      headers: { authorization: `Bearer ${aliceBoth}` },
    }),
    page2.res
  );
  assert.equal(page2.statusCode, 200);
  assert.deepEqual(page2.body.data.map((e) => e.id), ["a525_evt_a3"]);
  assert.equal(page2.body.pagination.hasMore, false);
  assert.equal(page2.body.pagination.nextCursor, null);

  // Max limit=50 allowed; 0, -1, 51, 1.5, abc rejected
  const maxOk = createMockRes();
  await ctx.handler(makeReq({ method: "GET", path: "/agent/v1/events", url: "/agent/v1/events?limit=50", headers: { authorization: `Bearer ${aliceBoth}` } }), maxOk.res);
  assert.equal(maxOk.statusCode, 200);
  for (const badQuery of [
    "?limit=0",
    "?limit=-1",
    "?limit=51",
    "?limit=1.5",
    "?limit=abc",
    "?limit=2&limit=3",
    "?userId=bob_agent_test",
    "?uid=bob_agent_test",
    "?sort=title",
    "?unknown=1",
    "?cursor=not_valid_json!!!",
    `?cursor=${"a".repeat(513)}`,
  ]) {
    const r = createMockRes();
    await ctx.handler(makeReq({ method: "GET", path: "/agent/v1/events", url: `/agent/v1/events${badQuery}`, headers: { authorization: `Bearer ${aliceBoth}` } }), r.res);
    assert.equal(r.statusCode, 400, `expected 400 for ${badQuery}`);
  }

  // Cross-user cursor replay rejected
  const crossCursor = createMockRes();
  await ctx.handler(
    makeReq({
      method: "GET",
      path: "/agent/v1/events",
      url: `/agent/v1/events?cursor=${encodeURIComponent(page1.body.pagination.nextCursor)}`,
      headers: { authorization: `Bearer ${bobBoth}` },
    }),
    crossCursor.res
  );
  assert.equal(crossCursor.statusCode, 400);
  assert.equal(crossCursor.body.error, "invalid_cursor");

  // Tampered cursor rejected
  const tamperedCursor = Buffer.from(
    JSON.stringify({ v: 1, uid: ALICE_UID, route: "/agent/v1/events", filtersHash: oauth.sha256Hex("events"), lastId: "a525_evt_b1", extra: 1 })
  ).toString("base64url");
  const tamperRes = createMockRes();
  await ctx.handler(
    makeReq({
      method: "GET",
      path: "/agent/v1/events",
      url: `/agent/v1/events?cursor=${tamperedCursor}`,
      headers: { authorization: `Bearer ${aliceBoth}` },
    }),
    tamperRes.res
  );
  assert.equal(tamperRes.statusCode, 400);

  // Event detail: own 200, foreign 404, missing 404, bad ID 400, query param 400
  const ownDetail = createMockRes();
  await ctx.handler(makeReq({ method: "GET", path: "/agent/v1/events/a525_evt_a1", headers: { authorization: `Bearer ${aliceBoth}` } }), ownDetail.res);
  assert.equal(ownDetail.statusCode, 200);
  assert.equal(ownDetail.body.data.id, "a525_evt_a1");
  assert.equal(JSON.stringify(ownDetail.body).includes("9876543210"), false);

  const foreignDetail = createMockRes();
  await ctx.handler(makeReq({ method: "GET", path: "/agent/v1/events/a525_evt_b1", headers: { authorization: `Bearer ${aliceBoth}` } }), foreignDetail.res);
  const missingDetail = createMockRes();
  await ctx.handler(makeReq({ method: "GET", path: "/agent/v1/events/a525_does_not_exist", headers: { authorization: `Bearer ${aliceBoth}` } }), missingDetail.res);
  assert.equal(foreignDetail.statusCode, 404);
  assert.equal(missingDetail.statusCode, 404);
  assert.deepEqual(foreignDetail.body, missingDetail.body);

  const badId = createMockRes();
  await ctx.handler(makeReq({ method: "GET", path: "/agent/v1/events/bad%2Fid", headers: { authorization: `Bearer ${aliceBoth}` } }), badId.res);
  assert.equal(badId.statusCode, 400);

  const detailQuery = createMockRes();
  await ctx.handler(makeReq({ method: "GET", path: "/agent/v1/events/a525_evt_a1", url: "/agent/v1/events/a525_evt_a1?userId=bob", headers: { authorization: `Bearer ${aliceBoth}` } }), detailQuery.res);
  assert.equal(detailQuery.statusCode, 400);

  // Revoked, expired, and disabled-client tokens rejected on events routes
  const revokeRes = createMockRes();
  await ctx.handler(makeReq({ method: "POST", path: "/agent/oauth/revoke", headers: { authorization: `Bearer ${aliceEventsOnly}` } }), revokeRes.res);
  assert.equal(revokeRes.statusCode, 200);
  const revokedEvents = createMockRes();
  await ctx.handler(makeReq({ method: "GET", path: "/agent/v1/events", headers: { authorization: `Bearer ${aliceEventsOnly}` } }), revokedEvents.res);
  assert.equal(revokedEvents.statusCode, 401);

  await db.collection(OAUTH_CLIENTS_COLLECTION).doc(TEST_CLIENT_ID).update({ enabled: false });
  const disabledClientEvents = createMockRes();
  await ctx.handler(makeReq({ method: "GET", path: "/agent/v1/events", headers: { authorization: `Bearer ${aliceBoth}` } }), disabledClientEvents.res);
  assert.equal(disabledClientEvents.statusCode, 401);
  await db.collection(OAUTH_CLIENTS_COLLECTION).doc(TEST_CLIENT_ID).update({ enabled: true });

  ctx.advanceMs(901 * 1000);
  const expiredEvents = createMockRes();
  await ctx.handler(makeReq({ method: "GET", path: "/agent/v1/events", headers: { authorization: `Bearer ${aliceBoth}` } }), expiredEvents.res);
  assert.equal(expiredEvents.statusCode, 401);
});

test("reminders & event reminders: enforces scope, filters, cross-tenant safety, redaction, and read-only methods", async () => {
  const ctx = makeFreshContext();
  await seedEventsAndReminders();

  const aliceBoth = await issueAccessToken(ctx, { idToken: "valid_alice_id_token", scope: ["events:read", "reminders:read"], ip: "198.51.100.31" });
  const aliceEventsOnly = await issueAccessToken(ctx, { idToken: "valid_alice_id_token", scope: ["events:read"], ip: "198.51.100.32" });
  const bobBoth = await issueAccessToken(ctx, { idToken: "valid_bob_id_token", scope: ["events:read", "reminders:read"], ip: "198.51.100.33" });

  // Snapshot docs before GETs to verify zero mutations
  const evtBefore = (await db.collection(EVENTS_COLLECTION).doc("a525_evt_a1").get()).data();
  const remBefore = (await db.collection(REMINDERS_COLLECTION).doc("a525_rem_a1").get()).data();

  // events:read-only token denied on both reminders routes
  const deniedRem = createMockRes();
  await ctx.handler(makeReq({ method: "GET", path: "/agent/v1/reminders", headers: { authorization: `Bearer ${aliceEventsOnly}` } }), deniedRem.res);
  assert.equal(deniedRem.statusCode, 403);
  assert.equal(deniedRem.body.error, "insufficient_scope");

  const deniedEvtRem = createMockRes();
  await ctx.handler(makeReq({ method: "GET", path: "/agent/v1/events/a525_evt_a1/reminders", headers: { authorization: `Bearer ${aliceEventsOnly}` } }), deniedEvtRem.res);
  assert.equal(deniedEvtRem.statusCode, 403);

  // List reminders returns only Alice's 3 reminders and strips ALL sensitive provider/PII fields
  const remList = createMockRes();
  await ctx.handler(makeReq({ method: "GET", path: "/agent/v1/reminders", headers: { authorization: `Bearer ${aliceBoth}` } }), remList.res);
  assert.equal(remList.statusCode, 200);
  assert.deepEqual(remList.body.data.map((r) => r.id), ["a525_rem_a1", "a525_rem_a2", "a525_rem_a3"]);
  const remSerialized = JSON.stringify(remList.body);
  for (const forbidden of [
    "9876543210",
    "1101234567",
    "whatsappInstanceId",
    "whatsappDispatchMode",
    "MSG_PROVIDER_123",
    "raw green api secret error",
    "CA0123456789abcdef0123456789abcdef",
    "raw twilio error",
    "seenOnWebsite",
    "Bob Reminder",
    "Foreign Linked Reminder",
    "Missing Owner Reminder",
    aliceBoth,
    oauth.sha256Hex(aliceBoth),
  ]) {
    assert.equal(remSerialized.includes(forbidden), false, `sensitive value leaked: ${forbidden}`);
  }

  // Supported filters & unsupported filters
  const filteredWa = createMockRes();
  await ctx.handler(
    makeReq({ method: "GET", path: "/agent/v1/reminders", url: "/agent/v1/reminders?whatsappStatus=failed", headers: { authorization: `Bearer ${aliceBoth}` } }),
    filteredWa.res
  );
  assert.equal(filteredWa.statusCode, 200);
  assert.deepEqual(filteredWa.body.data.map((r) => r.id), ["a525_rem_a2"]);

  const filteredVc = createMockRes();
  await ctx.handler(
    makeReq({ method: "GET", path: "/agent/v1/reminders", url: "/agent/v1/reminders?voiceCallStatus=skipped", headers: { authorization: `Bearer ${aliceBoth}` } }),
    filteredVc.res
  );
  assert.equal(filteredVc.statusCode, 200);
  assert.deepEqual(filteredVc.body.data.map((r) => r.id), ["a525_rem_a3"]);

  for (const badQ of ["?whatsappStatus=bogus", "?voiceCallStatus=bogus", "?userId=bob_agent_test", "?eventId=a525_evt_b1"]) {
    const r = createMockRes();
    await ctx.handler(makeReq({ method: "GET", path: "/agent/v1/reminders", url: `/agent/v1/reminders${badQ}`, headers: { authorization: `Bearer ${aliceBoth}` } }), r.res);
    assert.equal(r.statusCode, 400, `expected 400 for ${badQ}`);
  }

  // Pagination & cursor filter-binding check
  const rPage1 = createMockRes();
  await ctx.handler(makeReq({ method: "GET", path: "/agent/v1/reminders", url: "/agent/v1/reminders?limit=1", headers: { authorization: `Bearer ${aliceBoth}` } }), rPage1.res);
  assert.equal(rPage1.statusCode, 200);
  assert.deepEqual(rPage1.body.data.map((r) => r.id), ["a525_rem_a1"]);
  assert.equal(rPage1.body.pagination.hasMore, true);

  const cursorWrongFilter = createMockRes();
  await ctx.handler(
    makeReq({
      method: "GET",
      path: "/agent/v1/reminders",
      url: `/agent/v1/reminders?whatsappStatus=sent&cursor=${encodeURIComponent(rPage1.body.pagination.nextCursor)}`,
      headers: { authorization: `Bearer ${aliceBoth}` },
    }),
    cursorWrongFilter.res
  );
  assert.equal(cursorWrongFilter.statusCode, 400);
  assert.equal(cursorWrongFilter.body.error, "invalid_cursor");

  // Event reminders: own event excludes foreign-owned and missing-owner linked reminders
  const evtRems = createMockRes();
  await ctx.handler(makeReq({ method: "GET", path: "/agent/v1/events/a525_evt_a1/reminders", headers: { authorization: `Bearer ${aliceBoth}` } }), evtRems.res);
  assert.equal(evtRems.statusCode, 200);
  assert.deepEqual(evtRems.body.data.map((r) => r.id), ["a525_rem_a1", "a525_rem_a2"]);

  // Foreign event & missing event return uniform 404
  const foreignEvtRems = createMockRes();
  await ctx.handler(makeReq({ method: "GET", path: "/agent/v1/events/a525_evt_b1/reminders", headers: { authorization: `Bearer ${aliceBoth}` } }), foreignEvtRems.res);
  const missingEvtRems = createMockRes();
  await ctx.handler(makeReq({ method: "GET", path: "/agent/v1/events/a525_evt_missing/reminders", headers: { authorization: `Bearer ${aliceBoth}` } }), missingEvtRems.res);
  assert.equal(foreignEvtRems.statusCode, 404);
  assert.equal(missingEvtRems.statusCode, 404);
  assert.deepEqual(foreignEvtRems.body, missingEvtRems.body);

  // Bob cannot replay Alice's event reminder cursor
  const erPage1 = createMockRes();
  await ctx.handler(makeReq({ method: "GET", path: "/agent/v1/events/a525_evt_a1/reminders", url: "/agent/v1/events/a525_evt_a1/reminders?limit=1", headers: { authorization: `Bearer ${aliceBoth}` } }), erPage1.res);
  assert.equal(erPage1.statusCode, 200);
  const erCross = createMockRes();
  await ctx.handler(
    makeReq({
      method: "GET",
      path: "/agent/v1/events/a525_evt_b1/reminders",
      url: `/agent/v1/events/a525_evt_b1/reminders?cursor=${encodeURIComponent(erPage1.body.pagination.nextCursor)}`,
      headers: { authorization: `Bearer ${bobBoth}` },
    }),
    erCross.res
  );
  assert.equal(erCross.statusCode, 400);

  // Read-only method enforcement: POST, PATCH, PUT, DELETE return 405 on all 4 routes
  for (const method of ["POST", "PATCH", "PUT", "DELETE"]) {
    for (const p of ["/agent/v1/events", "/agent/v1/events/a525_evt_a1", "/agent/v1/reminders", "/agent/v1/events/a525_evt_a1/reminders"]) {
      const r = createMockRes();
      await ctx.handler(makeReq({ method, path: p, headers: { authorization: `Bearer ${aliceBoth}` } }), r.res);
      assert.equal(r.statusCode, 405, `expected 405 for ${method} ${p}`);
    }
  }

  // Verify documents remain unchanged after GET operations
  const evtAfter = (await db.collection(EVENTS_COLLECTION).doc("a525_evt_a1").get()).data();
  const remAfter = (await db.collection(REMINDERS_COLLECTION).doc("a525_rem_a1").get()).data();
  assert.deepEqual(evtAfter, evtBefore);
  assert.deepEqual(remAfter, remBefore);

  assertNoSensitiveValuesInLogs(ctx.logger, [aliceBoth, bobBoth, "9876543210", "1101234567", "MSG_PROVIDER_123", "CA0123456789abcdef0123456789abcdef"]);

  // Verify internal claim/dispatch states stay hidden from Agent API serializers
  const { serializeReminder } = require("../agentApi");
  const serializedCalling = serializeReminder("rem_int_1", {
    voiceCallStatus: "calling",
    claimToken: "secret_claim_token_xyz",
    leaseExpiresAt: new Date(BASE_TIME_MS),
    reconciliationCallSid: "CA_SECRET_RECON_SID",
    lateOutcome: "called",
    reconciliationRecordedAt: new Date(BASE_TIME_MS),
    reconciliationCallSidReason: "lease_expired",
  });
  assert.equal(serializedCalling.voiceCallStatus, "unknown");
  for (const forbidden of [
    "secret_claim_token_xyz",
    "leaseExpiresAt",
    "reconciliationCallSid",
    "CA_SECRET_RECON_SID",
    "lateOutcome",
    "reconciliationRecordedAt",
    "reconciliationCallSidReason",
  ]) {
    assert.equal(JSON.stringify(serializedCalling).includes(forbidden), false);
  }
  const serializedUnknown = serializeReminder("rem_int_2", {
    voiceCallStatus: "dispatch_unknown",
  });
  assert.equal(serializedUnknown.voiceCallStatus, "unknown");
});
