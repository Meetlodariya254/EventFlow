const test = require("node:test");
const assert = require("node:assert/strict");

const {
  validateGreenApiCredentials,
  assertCallerOwnsCredentialUid,
  toMaskedWhatsAppConfigStatus,
  resolveGreenApiCredentials,
} = require("../credentials");
const {
  redactSensitiveText,
  maskPhoneForLog,
  sanitizeGreenApiError,
  sanitizeTwilioError,
} = require("../redaction");
const { resolveStatusCheckCredentials } = require("../greenApiWebhookSecurity");

const GLOBAL_ID = "7100000001";
const GLOBAL_TOKEN = "global_super_secret_token_9999";
const CUSTOM_ID = "1101234567";
const CUSTOM_TOKEN = "custom_super_secret_token_1234";
const LEGACY_TOKEN = "legacy_plaintext_token_5678";
const TWILIO_SID = ["AC", "0123456789abcdef".repeat(2)].join("");
const TWILIO_TOKEN = "twilio_secret_auth_token_abcd";

test("assertCallerOwnsCredentialUid enforces auth and blocks cross-user/invalid UIDs", () => {
  assert.deepEqual(assertCallerOwnsCredentialUid(null, "userA"), {
    ok: false,
    status: 401,
    reason: "unauthenticated",
  });
  assert.deepEqual(assertCallerOwnsCredentialUid({ uid: "userA" }, "userB"), {
    ok: false,
    status: 403,
    reason: "cross_user_credential_access_denied",
  });
  assert.deepEqual(assertCallerOwnsCredentialUid({ uid: "userA" }, "../userB"), {
    ok: false,
    status: 400,
    reason: "invalid_user_id",
  });
  assert.deepEqual(assertCallerOwnsCredentialUid({ uid: "userA" }, "userA"), {
    ok: true,
    uid: "userA",
    reason: null,
  });
});

test("toMaskedWhatsAppConfigStatus masks instanceId and never returns apiToken", () => {
  const status = toMaskedWhatsAppConfigStatus({
    greenApiInstanceId: CUSTOM_ID,
    greenApiToken: CUSTOM_TOKEN,
  });
  assert.deepEqual(status, {
    configured: true,
    mode: "custom",
    source: "userSecrets",
    instanceIdMasked: "****4567",
  });
  assert.equal(JSON.stringify(status).includes(CUSTOM_TOKEN), false);
  assert.equal(JSON.stringify(status).includes(CUSTOM_ID), false);
  assert.deepEqual(toMaskedWhatsAppConfigStatus(null), {
    configured: false,
    mode: "global",
    instanceIdMasked: null,
  });
  assert.deepEqual(toMaskedWhatsAppConfigStatus({ greenApiInstanceId: CUSTOM_ID }), {
    configured: false,
    mode: "invalid",
    instanceIdMasked: null,
  });
});

test("validateGreenApiCredentials blocks missing, incomplete, and URL-injection inputs", () => {
  assert.equal(validateGreenApiCredentials({}).reason, "missing_both");
  assert.equal(validateGreenApiCredentials({ instanceId: CUSTOM_ID }).reason, "incomplete_pair");
  assert.equal(validateGreenApiCredentials({ apiToken: CUSTOM_TOKEN }).reason, "incomplete_pair");
  assert.equal(
    validateGreenApiCredentials({ instanceId: "1101/../99", apiToken: CUSTOM_TOKEN }).reason,
    "invalid_instance_id"
  );
  assert.equal(
    validateGreenApiCredentials({ instanceId: CUSTOM_ID, apiToken: "abc/../../getSettings?x=1" }).reason,
    "invalid_api_token"
  );
  assert.equal(
    validateGreenApiCredentials({ instanceId: CUSTOM_ID, apiToken: "tok with spaces" }).reason,
    "invalid_api_token"
  );
  assert.deepEqual(
    validateGreenApiCredentials({ instanceId: Number(CUSTOM_ID), apiToken: `  ${CUSTOM_TOKEN}  ` }),
    {
      valid: true,
      instanceId: CUSTOM_ID,
      apiToken: CUSTOM_TOKEN,
      reason: null,
    }
  );
});

test("resolveGreenApiCredentials prefers userSecrets, isolates users, and never mixes global/custom", async () => {
  const env = { GREEN_API_INSTANCE_ID: GLOBAL_ID, GREEN_API_TOKEN: GLOBAL_TOKEN };

  // userSecrets takes priority over legacy users doc
  const fromSecrets = await resolveGreenApiCredentials({
    userId: "userA",
    env,
    getUserSecret: async () => ({
      userId: "userA",
      greenApiInstanceId: CUSTOM_ID,
      greenApiToken: CUSTOM_TOKEN,
    }),
    getUserDoc: async () => ({
      uid: "userA",
      greenApiInstanceId: "1109999999",
      greenApiToken: LEGACY_TOKEN,
    }),
  });
  assert.equal(fromSecrets.ok, true);
  assert.equal(fromSecrets.source, "userSecrets");
  assert.equal(fromSecrets.instanceId, CUSTOM_ID);
  assert.equal(fromSecrets.dispatchMode, "custom");

  // Cross-owner userSecrets document rejected
  const crossOwner = await resolveGreenApiCredentials({
    userId: "userA",
    env,
    getUserSecret: async () => ({
      userId: "userB",
      greenApiInstanceId: CUSTOM_ID,
      greenApiToken: CUSTOM_TOKEN,
    }),
    getUserDoc: async () => null,
  });
  assert.deepEqual(crossOwner, { ok: false, reason: "credential_owner_mismatch" });

  // Path-traversal UID rejected
  const badUid = await resolveGreenApiCredentials({ userId: "../userB", env });
  assert.deepEqual(badUid, { ok: false, reason: "invalid_user_id" });

  // Partial custom creds MUST NOT mix with global apiToken
  const partialCustom = await resolveGreenApiCredentials({
    userId: "userA",
    env,
    getUserSecret: async () => ({ userId: "userA", greenApiInstanceId: CUSTOM_ID }),
    getUserDoc: async () => null,
  });
  assert.deepEqual(partialCustom, { ok: false, reason: "incomplete_custom_credentials" });

  // Failed Firestore read MUST fail closed (no silent global fallback)
  const secretErr = await resolveGreenApiCredentials({
    userId: "userA",
    env,
    getUserSecret: async () => {
      throw new Error("permission denied");
    },
    getUserDoc: async () => null,
  });
  assert.deepEqual(secretErr, { ok: false, reason: "user_secret_lookup_failed" });

  const userDocErr = await resolveGreenApiCredentials({
    userId: "userA",
    env,
    getUserSecret: async () => null,
    getUserDoc: async () => {
      throw new Error("unavailable");
    },
  });
  assert.deepEqual(userDocErr, { ok: false, reason: "user_doc_lookup_failed" });

  // Legacy dual-read works when userSecrets absent and flags legacyPlaintextSource
  const legacy = await resolveGreenApiCredentials({
    userId: "userA",
    env,
    getUserSecret: async () => null,
    getUserDoc: async () => ({
      uid: "userA",
      greenApiInstanceId: CUSTOM_ID,
      greenApiToken: LEGACY_TOKEN,
    }),
  });
  assert.equal(legacy.ok, true);
  assert.equal(legacy.source, "legacy_users_doc");
  assert.equal(legacy.legacyPlaintextSource, true);

  // Global fallback works only when no custom creds exist
  const globalRes = await resolveGreenApiCredentials({
    userId: "userA",
    env,
    getUserSecret: async () => null,
    getUserDoc: async () => ({ uid: "userA", displayName: "Alice" }),
  });
  assert.equal(globalRes.ok, true);
  assert.equal(globalRes.dispatchMode, "global");
  assert.equal(globalRes.source, "env");

  // Missing or partial global env fails closed
  assert.deepEqual(
    await resolveGreenApiCredentials({ env: {} }),
    { ok: false, reason: "global_credentials_not_configured" }
  );
  assert.deepEqual(
    await resolveGreenApiCredentials({ env: { GREEN_API_INSTANCE_ID: GLOBAL_ID } }),
    { ok: false, reason: "incomplete_global_credentials" }
  );
});

test("resolveStatusCheckCredentials checks userSecrets, rejects owner mismatch, and fails closed on errors", async () => {
  const env = { GREEN_API_INSTANCE_ID: GLOBAL_ID, GREEN_API_TOKEN: GLOBAL_TOKEN };

  const fromSecret = await resolveStatusCheckCredentials({
    reminderData: {
      userId: "userA",
      whatsappInstanceId: CUSTOM_ID,
      whatsappDispatchMode: "custom",
    },
    env,
    getUserSecret: async () => ({
      userId: "userA",
      greenApiInstanceId: CUSTOM_ID,
      greenApiToken: CUSTOM_TOKEN,
    }),
    getUserData: async () => null,
  });
  assert.equal(fromSecret.ok, true);
  assert.equal(fromSecret.source, "userSecrets");

  const mismatchOwner = await resolveStatusCheckCredentials({
    reminderData: {
      userId: "userA",
      whatsappInstanceId: CUSTOM_ID,
      whatsappDispatchMode: "custom",
    },
    env,
    getUserSecret: async () => ({
      userId: "userB",
      greenApiInstanceId: CUSTOM_ID,
      greenApiToken: CUSTOM_TOKEN,
    }),
  });
  assert.deepEqual(mismatchOwner, { ok: false, reason: "credential_owner_mismatch" });

  // Even legacy reminder without whatsappInstanceId must fail closed on lookup error
  const legacyErr = await resolveStatusCheckCredentials({
    reminderData: { userId: "userA" },
    env,
    getUserSecret: async () => {
      throw new Error("boom");
    },
  });
  assert.deepEqual(legacyErr, { ok: false, reason: "recorded_custom_instance_lookup_failed" });
});

test("redactSensitiveText and maskPhoneForLog strip URL tokens, auth headers, SIDs, query secrets, and PII", () => {
  const raw =
    `POST https://api.green-api.com/waInstance${CUSTOM_ID}/sendMessage/${CUSTOM_TOKEN} ` +
    `failed with Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secret and ` +
    `Basic dXNlcjpwYXNz url=https://example.com?token=abc123456&apiToken=xyz98765 ` +
    `sid=${TWILIO_SID} twilioToken=${TWILIO_TOKEN} apiToken="${LEGACY_TOKEN}"`;

  const redacted = redactSensitiveText(raw, [CUSTOM_TOKEN, TWILIO_TOKEN, LEGACY_TOKEN]);
  for (const leaked of [CUSTOM_TOKEN, LEGACY_TOKEN, TWILIO_SID, TWILIO_TOKEN, "eyJhbGciOiJIUzI1NiJ9.secret", "dXNlcjpwYXNz", "abc123456", "xyz98765"]) {
    assert.equal(redacted.includes(leaked), false, `secret leaked in redacted output: ${leaked}`);
  }
  assert.ok(redacted.includes("/waInstance1101234567/sendMessage/[REDACTED]"));
  assert.ok(redacted.includes("AC[REDACTED]"));

  assert.equal(maskPhoneForLog("+91 98765 43210"), "***3210");
  assert.equal(maskPhoneForLog("919876543210@c.us"), "***3210");
  assert.equal(maskPhoneForLog("12"), "***");
});

test("sanitizeGreenApiError and sanitizeTwilioError preserve diagnostic codes without leaking credentials", () => {
  const ga401 = sanitizeGreenApiError({
    status: 401,
    result: { error: `Unauthorized for /waInstance${CUSTOM_ID}/sendMessage/${CUSTOM_TOKEN}` },
    extraSecrets: [CUSTOM_TOKEN],
  });
  assert.equal(ga401.code, "green_api_auth_failed");
  assert.equal(ga401.logContext.httpStatus, 401);
  assert.equal(ga401.clientMessage.includes(CUSTOM_TOKEN), false);
  assert.equal(JSON.stringify(ga401).includes(CUSTOM_TOKEN), false);

  const ga466 = sanitizeGreenApiError({ status: 466, result: { error: "quota" } });
  assert.equal(ga466.code, "green_api_quota_exceeded");

  const gaNet = sanitizeGreenApiError({
    err: new Error(`fetch failed: https://api.green-api.com/waInstance${CUSTOM_ID}/sendMessage/${CUSTOM_TOKEN}`),
    extraSecrets: [CUSTOM_TOKEN],
  });
  assert.equal(gaNet.code, "green_api_network_error");
  assert.equal(JSON.stringify(gaNet).includes(CUSTOM_TOKEN), false);

  const twAuth = sanitizeTwilioError(
    { code: 20003, status: 401, message: `Authenticate failed for ${TWILIO_SID} with ${TWILIO_TOKEN}` },
    [TWILIO_SID, TWILIO_TOKEN]
  );
  assert.equal(twAuth.code, "twilio_auth_failed");
  assert.equal(twAuth.logContext.twilioCode, 20003);
  assert.equal(JSON.stringify(twAuth).includes(TWILIO_SID), false);
  assert.equal(JSON.stringify(twAuth).includes(TWILIO_TOKEN), false);

  const twInvalid = sanitizeTwilioError({ code: 21211, status: 400, message: "Invalid To phone number" });
  assert.equal(twInvalid.code, "twilio_error_21211");
  assert.equal(twInvalid.clientMessage, "Voice call reminder failed (provider code 21211).");
});
