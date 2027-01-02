const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const oauth = require("../oauth");
const { redactSensitiveText } = require("../redaction");

// ── Group A: PKCE S256 ───────────────────────────────────────────────────────

test("PKCE: matches RFC 7636 Appendix B official S256 test vector", () => {
  const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
  const expectedChallenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

  assert.equal(oauth.validateCodeVerifier(verifier), true);
  assert.equal(oauth.createCodeChallenge(verifier), expectedChallenge);
  assert.equal(oauth.validateCodeChallenge(expectedChallenge), true);
  assert.equal(oauth.verifyCodeChallenge(verifier, expectedChallenge), true);
  assert.equal(oauth.verifyCodeChallenge(verifier, expectedChallenge, "S256"), true);
});

test("PKCE: generated verifier/challenge pairs validate and reject bad inputs and plain method", () => {
  const verifier = oauth.generateCodeVerifier();
  assert.equal(verifier.length, 43);
  assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(oauth.validateCodeVerifier(verifier), true);

  const challenge = oauth.createCodeChallenge(verifier);
  assert.equal(challenge.length, 43);
  assert.match(challenge, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(oauth.validateCodeChallenge(challenge), true);
  assert.equal(oauth.verifyCodeChallenge(verifier, challenge, "S256"), true);

  // Wrong verifier and unsupported plain method
  const wrongVerifier = oauth.generateCodeVerifier();
  assert.equal(oauth.verifyCodeChallenge(wrongVerifier, challenge, "S256"), false);
  assert.equal(oauth.verifyCodeChallenge(verifier, verifier, "plain"), false);
  assert.equal(oauth.verifyCodeChallenge(verifier, challenge, "plain"), false);
  assert.equal(oauth.verifyCodeChallenge(verifier, challenge, ""), false);
  assert.equal(oauth.verifyCodeChallenge(verifier, challenge, null), false);

  // Malformed verifiers and challenges
  for (const bad of ["", "short", "a".repeat(42), "a".repeat(129), "a".repeat(42) + "!", null, undefined, 123, {}]) {
    assert.equal(oauth.validateCodeVerifier(bad), false);
    assert.throws(() => oauth.createCodeChallenge(bad), TypeError);
    assert.equal(oauth.verifyCodeChallenge(bad, challenge, "S256"), false);
  }
  for (const badChallenge of ["", "short", "a".repeat(42), "a".repeat(44), "a".repeat(42) + "=", null, undefined, 42]) {
    assert.equal(oauth.validateCodeChallenge(badChallenge), false);
    assert.equal(oauth.verifyCodeChallenge(verifier, badChallenge, "S256"), false);
  }

  // RFC 7636 allows '.' '_' '~' '-' up to 128 chars
  const validEdgeVerifier = "A.b_c~d-" + "x".repeat(120);
  assert.equal(validEdgeVerifier.length, 128);
  assert.equal(oauth.validateCodeVerifier(validEdgeVerifier), true);
  const edgeChallenge = oauth.createCodeChallenge(validEdgeVerifier);
  assert.equal(oauth.verifyCodeChallenge(validEdgeVerifier, edgeChallenge, "S256"), true);
});

// ── Group B: State ───────────────────────────────────────────────────────────

test("state: generates independent 32-byte base64url values and validates in constant time", () => {
  const source = fs.readFileSync(path.resolve(__dirname, "../oauth.js"), "utf8");
  assert.equal(/\bMath\.random\s*\(/.test(source), false, "oauth.js must never use Math.random()");
  assert.equal(/\b(firebase-admin|firebase-functions|express)\b/.test(source), false);

  const states = new Set();
  for (let i = 0; i < 32; i++) {
    const s = oauth.generateState();
    assert.equal(s.length, 43);
    assert.match(s, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(oauth.validateState(s), true);
    states.add(s);
  }
  assert.equal(states.size, 32, "independent state generations must be distinct");

  const st1 = oauth.generateState();
  const st2 = oauth.generateState();
  assert.equal(oauth.compareState(st1, st1), true);
  assert.equal(oauth.compareState(st1, st2), false);
  assert.equal(oauth.compareState(st1, st1.slice(0, -1)), false);
  assert.equal(oauth.compareState(st1, st1 + "a"), false);
  for (const bad of ["", undefined, null, "short", "a".repeat(42) + "!", "a".repeat(129), 123]) {
    assert.equal(oauth.validateState(bad), false);
    assert.equal(oauth.compareState(st1, bad), false);
    assert.equal(oauth.compareState(bad, st1), false);
  }
});

// ── Group C: Authorization Code and Access Token ─────────────────────────────

test("authorization code and access token: strict prefixes, 32-byte payload, distinctness", () => {
  const codes = new Set();
  const tokens = new Set();
  for (let i = 0; i < 32; i++) {
    const code = oauth.generateAuthorizationCode();
    const token = oauth.generateAccessToken();
    assert.ok(code.startsWith("ef_ac_"));
    assert.equal(code.length, 49);
    assert.equal(oauth.validateAuthorizationCode(code), true);
    assert.equal(oauth.validateAccessToken(code), false);

    assert.ok(token.startsWith("ef_at_"));
    assert.equal(token.length, 49);
    assert.equal(oauth.validateAccessToken(token), true);
    assert.equal(oauth.validateAuthorizationCode(token), false);

    codes.add(code);
    tokens.add(token);
  }
  assert.equal(codes.size, 32);
  assert.equal(tokens.size, 32);

  const sampleCode = oauth.generateAuthorizationCode();
  const sampleToken = oauth.generateAccessToken();
  for (const bad of [
    "",
    null,
    undefined,
    12345,
    sampleCode.slice(6),
    "ef_xx_" + sampleCode.slice(6),
    sampleCode.slice(0, -1),
    sampleCode + "x",
    ` ${sampleCode}`,
    `${sampleCode}\n`,
    "ef_ac_" + "a".repeat(42) + "=",
  ]) {
    assert.equal(oauth.validateAuthorizationCode(bad), false);
  }
  for (const bad of [
    "",
    null,
    undefined,
    12345,
    sampleToken.slice(6),
    "ef_rt_" + sampleToken.slice(6),
    sampleToken.slice(0, -1),
    sampleToken + "x",
    ` ${sampleToken}`,
    `${sampleToken}\n`,
    "ef_at_" + "a".repeat(42) + "+",
  ]) {
    assert.equal(oauth.validateAccessToken(bad), false);
  }

  // Ensure no refresh token generator exists in initial stage
  assert.equal("generateRefreshToken" in oauth, false);
});

// ── Group D: Hashing and Constant-Time Comparison ────────────────────────────

test("hashing and constantTimeEqual: known SHA-256 vectors, determinism, and safety", () => {
  // Known SHA-256 vector for "abc"
  const expectedHex = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
  const expectedB64Url = "ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0";

  assert.equal(oauth.sha256Hex("abc"), expectedHex);
  assert.equal(oauth.sha256Hex("abc"), expectedHex);
  assert.equal(oauth.sha256Hex("abc").length, 64);
  assert.equal(oauth.sha256Base64Url("abc"), expectedB64Url);
  assert.equal(oauth.sha256Base64Url("abc"), expectedB64Url);
  assert.equal(oauth.sha256Base64Url("abc").length, 43);

  for (const bad of ["", null, undefined, 123, Buffer.from("abc"), {}]) {
    assert.throws(() => oauth.sha256Hex(bad), TypeError);
    assert.throws(() => oauth.sha256Base64Url(bad), TypeError);
  }

  assert.equal(oauth.constantTimeEqual("hello", "hello"), true);
  assert.equal(oauth.constantTimeEqual("hello", "world"), false);
  assert.equal(oauth.constantTimeEqual("hello", "hell"), false);
  assert.equal(oauth.constantTimeEqual("", ""), true);
  assert.equal(oauth.constantTimeEqual(Buffer.from([1, 2, 3]), Buffer.from([1, 2, 3])), true);
  assert.equal(oauth.constantTimeEqual(Buffer.from([1, 2, 3]), Buffer.from([1, 2, 4])), false);
  assert.equal(oauth.constantTimeEqual(Buffer.from([1, 2]), Buffer.from([1, 2, 3])), false);
  assert.equal(oauth.constantTimeEqual(new Uint8Array([9, 8]), new Uint8Array([9, 8])), true);
  assert.equal(oauth.constantTimeEqual("abc", Buffer.from("abc")), false);
  assert.equal(oauth.constantTimeEqual(null, null), false);
  assert.equal(oauth.constantTimeEqual(undefined, "a"), false);
  assert.equal(oauth.constantTimeEqual(123, 123), false);
});

// ── Group E: Loopback Redirect URI Validation ────────────────────────────────

test("loopback redirect URI: accepts only literal 127.0.0.1 and [::1] ports 1024..65535 on /callback", () => {
  const validUris = [
    ["http://127.0.0.1:1024/callback", "127.0.0.1", 1024],
    ["http://127.0.0.1:49152/callback", "127.0.0.1", 49152],
    ["http://127.0.0.1:65535/callback", "127.0.0.1", 65535],
    ["http://[::1]:49152/callback", "[::1]", 49152],
  ];

  for (const [uri, expectedHost, expectedPort] of validUris) {
    const res = oauth.validateLoopbackRedirectUri(uri);
    assert.equal(res.valid, true);
    assert.equal(res.redirectUri, uri);
    assert.equal(res.host, expectedHost);
    assert.equal(res.port, expectedPort);
    assert.equal(res.pathname, "/callback");
    assert.equal(res.reason, null);
  }

  const invalidUris = [
    "http://localhost:49152/callback",
    "http://0.0.0.0:49152/callback",
    "http://192.168.1.10:49152/callback",
    "http://10.0.0.5:49152/callback",
    "http://8.8.8.8:49152/callback",
    "http://example.com:49152/callback",
    "http://127.0.0.1/callback",
    "http://[::1]/callback",
    "http://127.0.0.1:0/callback",
    "http://127.0.0.1:80/callback",
    "http://127.0.0.1:1023/callback",
    "http://127.0.0.1:65536/callback",
    "http://127.0.0.1:049152/callback",
    "http://127.0.0.1:49152/other",
    "http://127.0.0.1:49152/callback/",
    "http://127.0.0.1:49152/callback/extra",
    "http://127.0.0.1:49152/callback?x=1",
    "http://127.0.0.1:49152/callback#frag",
    "http://user:pass@127.0.0.1:49152/callback",
    "http://user@127.0.0.1:49152/callback",
    "https://127.0.0.1:49152/callback",
    "ftp://127.0.0.1:49152/callback",
    "javascript:alert(1)",
    "data:text/html,hi",
    "file:///callback",
    "http://2130706433:49152/callback",
    "http://0x7f000001:49152/callback",
    "http://127.1:49152/callback",
    "http://127.000.000.001:49152/callback",
    "http://[0:0:0:0:0:0:0:1]:49152/callback",
    "http://[::ffff:127.0.0.1]:49152/callback",
    "http://127.0.0.1:49152/callback\n",
    " http://127.0.0.1:49152/callback",
    "http://127.0.0.1:49152/callback ",
    "not-a-url",
    "",
    null,
    undefined,
    12345,
    {},
  ];

  for (const bad of invalidUris) {
    const res = oauth.validateLoopbackRedirectUri(bad);
    assert.equal(res.valid, false);
    assert.equal(res.redirectUri, null);
    assert.ok(typeof res.reason === "string" && res.reason.length > 0);
  }
});

// ── Group F: Scope Validation ────────────────────────────────────────────────

test("scopes: allows only initial read-only scopes and rejects write/unknown/duplicate/invalid", () => {
  assert.deepEqual(oauth.INITIAL_AGENT_SCOPES, ["events:read", "reminders:read"]);

  assert.deepEqual(oauth.validateRequestedScopes(["events:read"], ["events:read", "reminders:read"]), {
    valid: true,
    scopes: ["events:read"],
    scopeString: "events:read",
    reason: null,
  });
  assert.deepEqual(oauth.validateRequestedScopes("reminders:read", ["events:read", "reminders:read"]), {
    valid: true,
    scopes: ["reminders:read"],
    scopeString: "reminders:read",
    reason: null,
  });
  assert.deepEqual(
    oauth.validateRequestedScopes("events:read reminders:read", ["events:read", "reminders:read"]),
    {
      valid: true,
      scopes: ["events:read", "reminders:read"],
      scopeString: "events:read reminders:read",
      reason: null,
    }
  );

  // Disabled future write scopes rejected even if supplied in allowedScopes
  for (const writeScope of ["events:create", "events:update", "events:cancel"]) {
    const res = oauth.validateRequestedScopes([writeScope], [...oauth.INITIAL_AGENT_SCOPES, writeScope]);
    assert.equal(res.valid, false);
    assert.equal(res.reason, "disabled_write_scope");
  }

  assert.equal(oauth.validateRequestedScopes(["admin:all"], oauth.INITIAL_AGENT_SCOPES).reason, "unknown_scope");
  assert.equal(oauth.validateRequestedScopes(["events:read", "events:read"], oauth.INITIAL_AGENT_SCOPES).reason, "duplicate_scope");
  assert.equal(oauth.validateRequestedScopes([], oauth.INITIAL_AGENT_SCOPES).valid, false);
  assert.equal(oauth.validateRequestedScopes("", oauth.INITIAL_AGENT_SCOPES).valid, false);
  assert.equal(oauth.validateRequestedScopes("events:read  reminders:read", oauth.INITIAL_AGENT_SCOPES).valid, false);
  assert.equal(oauth.validateRequestedScopes(["reminders:read"], ["events:read"]).reason, "scope_not_allowed_for_client");
  assert.equal(oauth.validateRequestedScopes(["events:read"], []).valid, false);
  assert.equal(oauth.validateRequestedScopes(null, oauth.INITIAL_AGENT_SCOPES).valid, false);
  assert.equal(oauth.validateRequestedScopes([123], oauth.INITIAL_AGENT_SCOPES).valid, false);
});

// ── Group G: Public Client Configuration ─────────────────────────────────────

test("public client config: accepts valid public_native client and rejects secrets/privileged keys", () => {
  const validConfig = {
    clientId: "eventflow-agensi-local",
    clientType: "public_native",
    enabled: true,
    allowedRedirectPaths: ["/callback"],
    allowedScopes: ["events:read", "reminders:read"],
  };
  const ok = oauth.validatePublicClientConfig(validConfig);
  assert.equal(ok.valid, true);
  assert.equal(ok.client.clientId, "eventflow-agensi-local");
  assert.equal(Object.isFrozen(ok.client), true);

  assert.equal(oauth.validatePublicClientConfig({ ...validConfig, enabled: false }).reason, "client_disabled");
  assert.equal(oauth.validatePublicClientConfig({ ...validConfig, clientType: "confidential" }).reason, "unsupported_client_type");
  assert.equal(oauth.validatePublicClientConfig({ ...validConfig, clientId: "BAD ID!" }).reason, "invalid_client_id");
  assert.equal(oauth.validatePublicClientConfig({ ...validConfig, allowedScopes: ["events:create"] }).valid, false);
  assert.equal(oauth.validatePublicClientConfig({ ...validConfig, allowedRedirectPaths: ["/other"] }).valid, false);
  assert.equal(oauth.validatePublicClientConfig({ ...validConfig, clientSecret: "not-allowed" }).reason, "disallowed_client_field");
  assert.equal(oauth.validatePublicClientConfig({ ...validConfig, client_secret: "not-allowed" }).reason, "disallowed_client_field");
  assert.equal(oauth.validatePublicClientConfig({ ...validConfig, isAdmin: true }).reason, "disallowed_client_field");
  assert.equal(oauth.validatePublicClientConfig(null).valid, false);
});

// ── Group H: Redaction ───────────────────────────────────────────────────────

test("redaction: scrubs OAuth secrets, EventFlow prefixes, URLs, JSON logs, and preserves existing redaction", () => {
  const sampleAuthCode = oauth.generateAuthorizationCode();
  const sampleAccessToken = oauth.generateAccessToken();
  const sampleVerifier = oauth.generateCodeVerifier();
  const sampleChallenge = oauth.createCodeChallenge(sampleVerifier);
  const sampleRefresh = "rt_placeholder_value_9988776655";
  const sampleIdToken = "eyJhbGciOiJSUzI1NiJ9.mockpayload.mocksig";
  const sampleClientSecret = "cs_placeholder_value_11223344";
  const sampleGreenToken = "green_placeholder_token_55443322";
  const sampleTwilioSid = ["AC", "0123456789abcdef".repeat(2)].join("");

  const inputs = [
    `Bare code ${sampleAuthCode} and bare token ${sampleAccessToken}`,
    `Authorization: Bearer ${sampleAccessToken}`,
    `https://example.test/cb?code=${sampleAuthCode}&code_verifier=${sampleVerifier}&code_challenge=${sampleChallenge}`,
    `https://example.test/t?access_token=${sampleAccessToken}&refresh_token=${sampleRefresh}&id_token=${sampleIdToken}&client_secret=${sampleClientSecret}`,
    JSON.stringify({
      authorization_code: sampleAuthCode,
      code_verifier: sampleVerifier,
      code_challenge: sampleChallenge,
      access_token: sampleAccessToken,
      refresh_token: sampleRefresh,
      id_token: sampleIdToken,
      client_secret: sampleClientSecret,
      token: "tok_placeholder_12345678",
      password: "pw_placeholder_12345678",
      secret: "sec_placeholder_12345678",
    }),
    `POST https://api.green-api.com/waInstance1101234567/sendMessage/${sampleGreenToken} sid=${sampleTwilioSid}`,
  ];

  const sensitiveValues = [
    sampleAuthCode,
    sampleAccessToken,
    sampleVerifier,
    sampleChallenge,
    sampleRefresh,
    sampleIdToken,
    sampleClientSecret,
    sampleGreenToken,
    sampleTwilioSid,
    "tok_placeholder_12345678",
    "pw_placeholder_12345678",
    "sec_placeholder_12345678",
  ];

  for (const text of inputs) {
    const out = redactSensitiveText(text);
    for (const secret of sensitiveValues) {
      assert.equal(out.includes(secret), false, "redacted output retained a sensitive value");
    }
  }

  // Ordinary harmless text remains intact
  const benign = "Event Standup scheduled for 10:00 AM (statusCode: 200, providerCode: none). Source code ok.";
  assert.equal(redactSensitiveText(benign), benign);

  // Hostile object whose message getter throws must never crash or expose raw data
  const hostile = {
    get message() {
      throw new Error("getter exploded");
    },
  };
  assert.equal(redactSensitiveText(hostile), "[REDACTED_ERROR]");
});
