const test = require("node:test");
const assert = require("node:assert/strict");

const {
  timingSafeEquals,
  verifyWebhookAuth,
  parsePersonalChatId,
  parseWebhookPayload,
  isInstanceAuthorizedForReminder,
  matchesReminderPhone,
  getEffectiveCurrentStatus,
  shouldApplyStatusUpdate,
  buildSentReminderUpdate,
  resolveStatusCheckCredentials,
  createGreenApiWebhookHandler,
} = require("../greenApiWebhookSecurity");

const GLOBAL_ID = "7100000001";
const CUSTOM_A_ID = "1101111111";
const CUSTOM_B_ID = "1102222222";
const WEBHOOK_SECRET = "test-webhook-bearer-secret-value";

function createMockDb(seed = {}) {
  const store = {
    reminders: structuredClone(seed.reminders || {}),
    events: structuredClone(seed.events || {}),
  };

  function makeQuery(collectionName, filters = [], maxDocs = Infinity) {
    return {
      where(field, op, value) {
        return makeQuery(collectionName, [...filters, { field, op, value }], maxDocs);
      },
      limit(n) {
        return makeQuery(collectionName, filters, n);
      },
      async get() {
        const col = store[collectionName] || {};
        const matches = Object.entries(col)
          .filter(([, data]) =>
            filters.every((f) => {
              if (f.op === "==") return data[f.field] === f.value;
              throw new Error(`Unsupported mock op: ${f.op}`);
            })
          )
          .slice(0, maxDocs);

        const docs = matches.map(([id, data]) => ({
          id,
          data: () => ({ ...data }),
          ref: {
            async update(patch) {
              store[collectionName][id] = { ...store[collectionName][id], ...patch };
            },
          },
        }));
        return { empty: docs.length === 0, docs };
      },
    };
  }

  return {
    store,
    collection(name) {
      return {
        where: (field, op, value) => makeQuery(name, [{ field, op, value }]),
        doc(id) {
          return {
            async update(patch) {
              if (!store[name]?.[id]) throw new Error(`Missing doc ${name}/${id}`);
              store[name][id] = { ...store[name][id], ...patch };
            },
          };
        },
      };
    },
  };
}

function createMockLogger() {
  const logs = [];
  return {
    logs,
    info: (msg, meta) => logs.push({ level: "info", msg, meta }),
    warn: (msg, meta) => logs.push({ level: "warn", msg, meta }),
    error: (msg, meta) => logs.push({ level: "error", msg, meta }),
  };
}

function createMockRes() {
  return {
    statusCode: 200,
    body: "",
    status(code) {
      this.statusCode = code;
      return this;
    },
    send(payload) {
      this.body = payload;
      return this;
    },
  };
}

test("timingSafeEquals handles matching, mismatching, different-length, and non-string inputs", () => {
  assert.equal(timingSafeEquals("secret-abc", "secret-abc"), true);
  assert.equal(timingSafeEquals("secret-abc", "secret-abd"), false);
  assert.equal(timingSafeEquals("short", "much-longer-secret"), false);
  assert.equal(timingSafeEquals("é", "e"), false);
  assert.equal(timingSafeEquals(123, "123"), false);
});

test("verifyWebhookAuth enforces Authorization Bearer only and fails closed by default", () => {
  // Default mode is enforce
  assert.equal(verifyWebhookAuth({ headers: {} }, WEBHOOK_SECRET).status, 401);
  assert.equal(verifyWebhookAuth({ headers: {} }, "").status, 503);

  // Query param ?token= and custom X-Webhook-Secret are NOT accepted (Green API uses webhookUrlToken -> Bearer)
  assert.equal(
    verifyWebhookAuth({ headers: {}, query: { token: WEBHOOK_SECRET } }, WEBHOOK_SECRET, "enforce").ok,
    false
  );
  assert.equal(
    verifyWebhookAuth({ headers: { "x-webhook-secret": WEBHOOK_SECRET } }, WEBHOOK_SECRET, "enforce").ok,
    false
  );

  // Valid Bearer token accepted
  assert.equal(
    verifyWebhookAuth({ headers: { authorization: `Bearer ${WEBHOOK_SECRET}` } }, WEBHOOK_SECRET, "enforce").ok,
    true
  );

  // Warn mode logs warning without blocking
  const warnRes = verifyWebhookAuth({ headers: {} }, WEBHOOK_SECRET, "warn");
  assert.equal(warnRes.ok, true);
  assert.equal(warnRes.authenticated, false);
  assert.equal(warnRes.wouldBlockInEnforce, true);
});

test("parsePersonalChatId accepts full international chat IDs and rejects empty/local/group/malformed IDs", () => {
  for (const [input, phone] of [
    ["919876543210@c.us", "919876543210"],
    ["14155550100@c.us", "14155550100"],
    ["447911123456@c.us", "447911123456"],
  ]) {
    assert.deepEqual(parsePersonalChatId(input), { valid: true, phone, reason: null });
  }

  for (const bad of ["", " ", "@c.us", " @c.us", "1@c.us", "9876543210@c.us", "919876543210@g.us", "123@newsletter", 123, {}]) {
    assert.equal(parsePersonalChatId(bad).valid, false, `expected invalid: ${JSON.stringify(bad)}`);
  }
});

test("parseWebhookPayload supports official Green API statuses and legitimate event types", () => {
  for (const st of ["sent", "delivered", "read", "failed", "noAccount", "suspended", "noActiveSession"]) {
    const parsed = parseWebhookPayload({
      typeWebhook: "outgoingMessageStatus",
      instanceData: { idInstance: Number(GLOBAL_ID) },
      idMessage: "BAE5001",
      status: st,
    });
    assert.equal(parsed.valid, true, st);
    assert.equal(parsed.status, st.toLowerCase());
  }

  // outgoingAPIMessageReceived without status
  const apiMsg = parseWebhookPayload({
    typeWebhook: "outgoingAPIMessageReceived",
    instanceData: { idInstance: GLOBAL_ID },
    idMessage: "BAE5002",
  });
  assert.equal(apiMsg.valid, true);
  assert.equal(apiMsg.statusMissing, true);

  // Other legitimate event types acknowledged as ignored
  for (const typeWebhook of ["stateInstanceChanged", "deviceInfo", "incomingCall", "outgoingMessageReceived"]) {
    const res = parseWebhookPayload({ typeWebhook, instanceData: { idInstance: GLOBAL_ID } });
    assert.equal(res.valid, true, typeWebhook);
    assert.equal(res.ignored, true, typeWebhook);
  }

  // Non-string/malformed rejected strictly
  assert.equal(parseWebhookPayload(null).valid, false);
  assert.equal(parseWebhookPayload([]).valid, false);
  assert.equal(parseWebhookPayload({ typeWebhook: "outgoingMessageStatus", idMessage: 42, status: "read" }).valid, false);
  assert.equal(parseWebhookPayload({ typeWebhook: "outgoingMessageStatus", idMessage: "m1", status: ["read"] }).valid, false);
  assert.equal(parseWebhookPayload({ typeWebhook: "outgoingMessageStatus", idMessage: "m1", status: "bogus" }).valid, false);
  assert.equal(parseWebhookPayload({ typeWebhook: "incomingMessageReceived", senderData: { chatId: "@c.us" } }).valid, false);
  assert.equal(
    parseWebhookPayload({
      typeWebhook: "incomingMessageReceived",
      instanceData: { idInstance: "bad!" },
      senderData: { chatId: "919876543210@c.us" },
    }).reason,
    "invalid_instance_id"
  );
});

test("shouldApplyStatusUpdate prevents regressions across read, delivered, failed, and provider error statuses", () => {
  assert.equal(shouldApplyStatusUpdate("unknown", "sent"), true);
  assert.equal(shouldApplyStatusUpdate("sent", "delivered"), true);
  assert.equal(shouldApplyStatusUpdate("delivered", "read"), true);
  assert.equal(shouldApplyStatusUpdate("read", "sent"), false);
  assert.equal(shouldApplyStatusUpdate("read", "delivered"), false);
  assert.equal(shouldApplyStatusUpdate("read", "failed"), false);
  assert.equal(shouldApplyStatusUpdate("delivered", "sent"), false);
  assert.equal(shouldApplyStatusUpdate("delivered", "failed"), false);
  assert.equal(shouldApplyStatusUpdate("delivered", "noaccount"), false);
  assert.equal(shouldApplyStatusUpdate("sent", "failed"), true);
  assert.equal(shouldApplyStatusUpdate("failed", "sent"), false);
  assert.equal(shouldApplyStatusUpdate("noaccount", "sent"), false);
  assert.equal(shouldApplyStatusUpdate("suspended", "noaccount"), false);
  assert.equal(shouldApplyStatusUpdate("failed", "delivered"), true);
  assert.equal(shouldApplyStatusUpdate("failed", "read"), true);
  assert.equal(getEffectiveCurrentStatus({ whatsappStatus: "failed", whatsappReadStatus: "unknown" }), "failed");
});

test("buildSentReminderUpdate persists whatsappInstanceId and whatsappDispatchMode", () => {
  const update = buildSentReminderUpdate({
    messageId: "MSG123",
    instanceId: CUSTOM_A_ID,
    dispatchMode: "custom",
    sentAt: "TS",
  });
  assert.deepEqual(update, {
    whatsappStatus: "sent",
    whatsappMessageId: "MSG123",
    whatsappInstanceId: CUSTOM_A_ID,
    whatsappDispatchMode: "custom",
    whatsappSentAt: "TS",
  });
});

test("resolveStatusCheckCredentials honors recorded dispatch identity without silent fallback", async () => {
  // Custom reminder whose user changed instance -> MUST NOT silently poll new/global instance
  const changedCustom = await resolveStatusCheckCredentials({
    reminderData: {
      userId: "userA",
      whatsappInstanceId: CUSTOM_A_ID,
      whatsappDispatchMode: "custom",
    },
    env: { GREEN_API_INSTANCE_ID: GLOBAL_ID, GREEN_API_TOKEN: "global-tok" },
    getUserData: async () => ({ greenApiInstanceId: CUSTOM_B_ID, greenApiToken: "new-valid-tok" }),
  });
  assert.equal(changedCustom.ok, false);
  assert.equal(changedCustom.reason, "recorded_custom_instance_mismatch");

  // Custom reminder whose lookup throws -> MUST NOT silently poll global instance
  const failedLookup = await resolveStatusCheckCredentials({
    reminderData: {
      userId: "userA",
      whatsappInstanceId: CUSTOM_A_ID,
      whatsappDispatchMode: "custom",
    },
    env: { GREEN_API_INSTANCE_ID: GLOBAL_ID, GREEN_API_TOKEN: "global-tok" },
    getUserData: async () => {
      throw new Error("firestore down");
    },
  });
  assert.equal(failedLookup.ok, false);
  assert.equal(failedLookup.reason, "recorded_custom_instance_lookup_failed");

  // Global reminder after global instance rotated -> MUST NOT send new token to wrong instance
  const rotatedGlobal = await resolveStatusCheckCredentials({
    reminderData: {
      userId: "userA",
      whatsappInstanceId: GLOBAL_ID,
      whatsappDispatchMode: "global",
    },
    env: { GREEN_API_INSTANCE_ID: "7199999999", GREEN_API_TOKEN: "rotated-tok" },
    getUserData: async () => null,
  });
  assert.equal(rotatedGlobal.ok, false);
  assert.equal(rotatedGlobal.reason, "recorded_global_instance_mismatch");

  // Matching global reminder succeeds
  const matchingGlobal = await resolveStatusCheckCredentials({
    reminderData: {
      userId: "userA",
      whatsappInstanceId: GLOBAL_ID,
      whatsappDispatchMode: "global",
    },
    env: { GREEN_API_INSTANCE_ID: GLOBAL_ID, GREEN_API_TOKEN: "global-tok" },
    getUserData: async () => null,
  });
  assert.deepEqual(matchingGlobal, {
    ok: true,
    instanceId: GLOBAL_ID,
    apiToken: "global-tok",
    dispatchMode: "global",
    source: "env",
  });

  // Legacy reminder without whatsappInstanceId retains fallback with legacyFallback flag
  const legacy = await resolveStatusCheckCredentials({
    reminderData: { userId: "userA" },
    env: { GREEN_API_INSTANCE_ID: GLOBAL_ID, GREEN_API_TOKEN: "global-tok" },
    getUserData: async () => null,
  });
  assert.equal(legacy.ok, true);
  assert.equal(legacy.legacyFallback, true);
});

test("webhook handler enforces auth, validates payloads even in warn mode, and never leaks secrets", async () => {
  const db = createMockDb();
  const logger = createMockLogger();

  const enforceHandler = createGreenApiWebhookHandler({
    db,
    serverTimestamp: () => "NOW",
    logger,
    getConfig: () => ({
      webhookSecret: WEBHOOK_SECRET,
      authMode: "enforce",
      globalInstanceId: GLOBAL_ID,
    }),
  });

  // Missing auth -> 401
  const res1 = createMockRes();
  await enforceHandler({ method: "POST", headers: {}, body: { typeWebhook: "stateInstanceChanged" } }, res1);
  assert.equal(res1.statusCode, 401);

  // Wrong auth -> 401, secret not logged
  const res2 = createMockRes();
  await enforceHandler(
    { method: "POST", headers: { authorization: "Bearer wrong-secret-abc" }, body: {} },
    res2
  );
  assert.equal(res2.statusCode, 401);
  assert.equal(JSON.stringify(logger.logs).includes("wrong-secret-abc"), false);
  assert.equal(JSON.stringify(logger.logs).includes(WEBHOOK_SECRET), false);

  // Warn mode STILL rejects malformed/empty chatId payloads with 400
  const warnHandler = createGreenApiWebhookHandler({
    db,
    serverTimestamp: () => "NOW",
    logger,
    getConfig: () => ({
      webhookSecret: WEBHOOK_SECRET,
      authMode: "warn",
      globalInstanceId: GLOBAL_ID,
    }),
  });
  const res3 = createMockRes();
  await warnHandler(
    {
      method: "POST",
      headers: {},
      body: { typeWebhook: "incomingMessageReceived", instanceData: { idInstance: CUSTOM_A_ID }, senderData: { chatId: "@c.us" } },
    },
    res3
  );
  assert.equal(res3.statusCode, 400);
});

test("webhook handler blocks phone-suffix suppression on shared global instance and allows exact custom-instance match", async () => {
  const db = createMockDb({
    reminders: {
      globalA: {
        userId: "userA",
        eventId: "evGA",
        mobileNumber: "9876543210",
        whatsappStatus: "sent",
        whatsappReadStatus: "unknown",
        whatsappInstanceId: GLOBAL_ID,
        whatsappDispatchMode: "global",
        voiceCallStatus: "pending",
      },
      customA: {
        userId: "userA",
        eventId: "evCA",
        mobileNumber: "+91 98765 43210",
        whatsappStatus: "sent",
        whatsappReadStatus: "unknown",
        whatsappInstanceId: CUSTOM_A_ID,
        whatsappDispatchMode: "custom",
        voiceCallStatus: "pending",
      },
      customB: {
        userId: "userB",
        eventId: "evCB",
        mobileNumber: "+91 98765 43210",
        whatsappStatus: "sent",
        whatsappReadStatus: "unknown",
        whatsappInstanceId: CUSTOM_B_ID,
        whatsappDispatchMode: "custom",
        voiceCallStatus: "pending",
      },
    },
    events: {
      evGA: { reminderStatus: "whatsapp_sent" },
      evCA: { reminderStatus: "whatsapp_sent" },
      evCB: { reminderStatus: "whatsapp_sent" },
    },
  });

  const handler = createGreenApiWebhookHandler({
    db,
    serverTimestamp: () => "NOW",
    logger: createMockLogger(),
    getConfig: () => ({
      webhookSecret: WEBHOOK_SECRET,
      authMode: "enforce",
      globalInstanceId: GLOBAL_ID,
    }),
  });

  // Reply on shared GLOBAL instance MUST NOT suppress globalA
  const resGlobal = createMockRes();
  await handler(
    {
      method: "POST",
      headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
      body: {
        typeWebhook: "incomingMessageReceived",
        instanceData: { idInstance: GLOBAL_ID },
        senderData: { chatId: "919876543210@c.us" },
      },
    },
    resGlobal
  );
  assert.equal(resGlobal.statusCode, 200);
  assert.equal(db.store.reminders.globalA.voiceCallStatus, "pending");
  assert.equal(db.store.reminders.customA.voiceCallStatus, "pending");
  assert.equal(db.store.reminders.customB.voiceCallStatus, "pending");

  // Reply on User A's CUSTOM instance suppresses ONLY customA (never globalA or customB)
  const resCustomA = createMockRes();
  await handler(
    {
      method: "POST",
      headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
      body: {
        typeWebhook: "incomingMessageReceived",
        instanceData: { idInstance: CUSTOM_A_ID },
        senderData: { chatId: "919876543210@c.us" },
      },
    },
    resCustomA
  );
  assert.equal(resCustomA.statusCode, 200);
  assert.equal(db.store.reminders.customA.voiceCallStatus, "skipped");
  assert.equal(db.store.reminders.customA.whatsappReadStatus, "read");
  assert.equal(db.store.events.evCA.reminderStatus, "whatsapp_read");
  assert.equal(db.store.reminders.globalA.voiceCallStatus, "pending");
  assert.equal(db.store.reminders.customB.voiceCallStatus, "pending");
});

test("webhook handler blocks cross-instance status spoofing, multi-tenant custom collision, and status regression", async () => {
  const db = createMockDb({
    reminders: {
      r1: {
        userId: "userA",
        eventId: "ev1",
        whatsappMessageId: "MSG_A",
        whatsappStatus: "sent",
        whatsappReadStatus: "unknown",
        whatsappInstanceId: CUSTOM_A_ID,
        whatsappDispatchMode: "custom",
        voiceCallStatus: "pending",
      },
      rCalled: {
        userId: "userA",
        eventId: "evCalled",
        whatsappMessageId: "MSG_CALLED",
        whatsappStatus: "sent",
        whatsappReadStatus: "delivered",
        whatsappInstanceId: GLOBAL_ID,
        whatsappDispatchMode: "global",
        voiceCallStatus: "called",
      },
      rShared1: {
        userId: "userA",
        eventId: "evS1",
        mobileNumber: "919876543210",
        whatsappInstanceId: "1109999999",
        whatsappDispatchMode: "custom",
        whatsappReadStatus: "unknown",
        voiceCallStatus: "pending",
      },
      rShared2: {
        userId: "userB",
        eventId: "evS2",
        mobileNumber: "919876543210",
        whatsappInstanceId: "1109999999",
        whatsappDispatchMode: "custom",
        whatsappReadStatus: "unknown",
        voiceCallStatus: "pending",
      },
    },
    events: {
      ev1: { reminderStatus: "whatsapp_sent" },
      evCalled: { reminderStatus: "call_triggered" },
      evS1: { reminderStatus: "whatsapp_sent" },
      evS2: { reminderStatus: "whatsapp_sent" },
    },
  });

  const handler = createGreenApiWebhookHandler({
    db,
    serverTimestamp: () => "NOW",
    logger: createMockLogger(),
    getConfig: () => ({
      webhookSecret: WEBHOOK_SECRET,
      authMode: "enforce",
      globalInstanceId: GLOBAL_ID,
    }),
  });

  // Wrong instanceId attempting to spoof read on MSG_A -> 403
  const resSpoof = createMockRes();
  await handler(
    {
      method: "POST",
      headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
      body: {
        typeWebhook: "outgoingMessageStatus",
        instanceData: { idInstance: CUSTOM_B_ID },
        idMessage: "MSG_A",
        status: "read",
      },
    },
    resSpoof
  );
  assert.equal(resSpoof.statusCode, 403);
  assert.equal(db.store.reminders.r1.voiceCallStatus, "pending");

  // Valid status read, then stale delivered must NOT regress whatsappReadStatus
  const resRead = createMockRes();
  await handler(
    {
      method: "POST",
      headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
      body: {
        typeWebhook: "outgoingMessageStatus",
        instanceData: { idInstance: CUSTOM_A_ID },
        idMessage: "MSG_A",
        status: "read",
      },
    },
    resRead
  );
  assert.equal(resRead.statusCode, 200);
  assert.equal(db.store.reminders.r1.whatsappReadStatus, "read");
  assert.equal(db.store.reminders.r1.voiceCallStatus, "skipped");

  const resStale = createMockRes();
  await handler(
    {
      method: "POST",
      headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
      body: {
        typeWebhook: "outgoingMessageStatus",
        instanceData: { idInstance: CUSTOM_A_ID },
        idMessage: "MSG_A",
        status: "delivered",
      },
    },
    resStale
  );
  assert.equal(resStale.statusCode, 200);
  assert.equal(db.store.reminders.r1.whatsappReadStatus, "read");

  // Late read on already-called reminder updates read status without overwriting voiceCallStatus="called"
  const resLateRead = createMockRes();
  await handler(
    {
      method: "POST",
      headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
      body: {
        typeWebhook: "outgoingMessageStatus",
        instanceData: { idInstance: GLOBAL_ID },
        idMessage: "MSG_CALLED",
        status: "read",
      },
    },
    resLateRead
  );
  assert.equal(resLateRead.statusCode, 200);
  assert.equal(db.store.reminders.rCalled.whatsappReadStatus, "read");
  assert.equal(db.store.reminders.rCalled.voiceCallStatus, "called");

  // Same custom instanceId matched across 2 different users -> refuse cross-tenant suppression
  const resCross = createMockRes();
  await handler(
    {
      method: "POST",
      headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
      body: {
        typeWebhook: "incomingMessageReceived",
        instanceData: { idInstance: "1109999999" },
        senderData: { chatId: "919876543210@c.us" },
      },
    },
    resCross
  );
  assert.equal(resCross.statusCode, 200);
  assert.equal(db.store.reminders.rShared1.voiceCallStatus, "pending");
  assert.equal(db.store.reminders.rShared2.voiceCallStatus, "pending");

  // Compatible legitimate non-EventFlow event / unknown messageId -> 200 OK
  const resOther = createMockRes();
  await handler(
    {
      method: "POST",
      headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
      body: {
        typeWebhook: "outgoingMessageStatus",
        instanceData: { idInstance: GLOBAL_ID },
        idMessage: "NON_EVENTFLOW_ID",
        status: "delivered",
      },
    },
    resOther
  );
  assert.equal(resOther.statusCode, 200);
});

test("isInstanceAuthorizedForReminder distinguishes shared global vs custom isolation", () => {
  const globalMatch = isInstanceAuthorizedForReminder({
    webhookInstanceId: GLOBAL_ID,
    reminderInstanceId: GLOBAL_ID,
    reminderDispatchMode: "global",
    globalInstanceId: GLOBAL_ID,
    mode: "enforce",
  });
  assert.equal(globalMatch.allowed, true);
  assert.equal(globalMatch.isSharedGlobalInstance, true);
  assert.equal(globalMatch.tenantIsolated, false);

  assert.equal(
    matchesReminderPhone({ senderPhone: "919876543210", reminderMobileNumber: "9876543210" }),
    true
  );
  assert.equal(
    matchesReminderPhone({ senderPhone: "9876543210", reminderMobileNumber: "919876543210" }),
    false
  );
});
