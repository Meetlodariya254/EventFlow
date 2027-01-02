const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createSetWhatsAppConfigHandler,
  createGetWhatsAppConfigStatusHandler,
  createClearWhatsAppConfigHandler,
} = require("../whatsappConfig");

class MockHttpsError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function createMockDb(seed = {}) {
  const store = {
    userSecrets: structuredClone(seed.userSecrets || {}),
    users: structuredClone(seed.users || {}),
  };

  return {
    store,
    collection(name) {
      return {
        doc(id) {
          return {
            async get() {
              const data = store[name]?.[id];
              return {
                exists: data !== undefined,
                data: () => (data ? { ...data } : undefined),
              };
            },
            async set(data, options) {
              if (!store[name]) store[name] = {};
              if (options?.merge && store[name][id]) {
                store[name][id] = { ...store[name][id], ...data };
              } else {
                store[name][id] = { ...data };
              }
            },
            async delete() {
              if (store[name]) delete store[name][id];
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

const VALID_ID = "1101234567";
const VALID_TOKEN = "green_api_valid_token_abc123";
const UPDATED_ID = "1107654321";
const UPDATED_TOKEN = "green_api_updated_token_xyz789";

test("all 3 WhatsApp config handlers reject unauthenticated and invalid-UID callers", async () => {
  const db = createMockDb();
  const logger = createMockLogger();
  const setFn = createSetWhatsAppConfigHandler({ db, serverTimestamp: () => "NOW", logger, HttpsErrorImpl: MockHttpsError });
  const getFn = createGetWhatsAppConfigStatusHandler({ db, logger, HttpsErrorImpl: MockHttpsError });
  const clearFn = createClearWhatsAppConfigHandler({ db, logger, HttpsErrorImpl: MockHttpsError });

  for (const fn of [setFn, getFn, clearFn]) {
    await assert.rejects(() => fn({ auth: null, data: {} }), (e) => e.code === "unauthenticated");
    await assert.rejects(() => fn({ auth: { uid: "../other" }, data: {} }), (e) => e.code === "unauthenticated");
  }
});

test("all 3 WhatsApp config handlers reject cross-user UID spoofing and malformed payloads", async () => {
  const db = createMockDb();
  const logger = createMockLogger();
  const setFn = createSetWhatsAppConfigHandler({ db, serverTimestamp: () => "NOW", logger, HttpsErrorImpl: MockHttpsError });
  const getFn = createGetWhatsAppConfigStatusHandler({ db, logger, HttpsErrorImpl: MockHttpsError });
  const clearFn = createClearWhatsAppConfigHandler({ db, logger, HttpsErrorImpl: MockHttpsError });

  for (const fn of [setFn, getFn, clearFn]) {
    await assert.rejects(
      () => fn({ auth: { uid: "userA" }, data: { userId: "userB", instanceId: VALID_ID, apiToken: VALID_TOKEN } }),
      (e) => e.code === "permission-denied"
    );
    await assert.rejects(
      () => fn({ auth: { uid: "userA" }, data: { uid: "userB" } }),
      (e) => e.code === "permission-denied"
    );
    await assert.rejects(
      () => fn({ auth: { uid: "userA" }, data: ["not-an-object"] }),
      (e) => e.code === "invalid-argument"
    );
  }
});

test("setWhatsAppConfig rejects invalid instance IDs and tokens without echoing secrets", async () => {
  const db = createMockDb();
  const logger = createMockLogger();
  const setFn = createSetWhatsAppConfigHandler({ db, serverTimestamp: () => "NOW", logger, HttpsErrorImpl: MockHttpsError });

  for (const bad of [
    {},
    { instanceId: VALID_ID },
    { apiToken: VALID_TOKEN },
    { instanceId: "abc", apiToken: VALID_TOKEN },
    { instanceId: "1101/../99", apiToken: VALID_TOKEN },
    { instanceId: VALID_ID, apiToken: "short" },
    { instanceId: VALID_ID, apiToken: "bad/../../token?x=1" },
    { instanceId: VALID_ID, apiToken: "bad token spaces" },
  ]) {
    await assert.rejects(
      () => setFn({ auth: { uid: "userA" }, data: bad }),
      (e) => e.code === "invalid-argument" && !e.message.includes("bad/../../")
    );
  }

  assert.deepEqual(db.store.userSecrets, {});
  assert.deepEqual(db.store.users, {});
});

test("set/get/clear workflow stores only in userSecrets, returns masked status, and never leaks tokens", async () => {
  const db = createMockDb();
  const logger = createMockLogger();
  const setFn = createSetWhatsAppConfigHandler({ db, serverTimestamp: () => "TS1", logger, HttpsErrorImpl: MockHttpsError });
  const getFn = createGetWhatsAppConfigStatusHandler({ db, logger, HttpsErrorImpl: MockHttpsError });
  const clearFn = createClearWhatsAppConfigHandler({ db, logger, HttpsErrorImpl: MockHttpsError });

  // Initially global
  assert.deepEqual(await getFn({ auth: { uid: "userA" }, data: null }), {
    configured: false,
    mode: "global",
    instanceIdMasked: null,
    legacyPresent: false,
  });

  // Save
  const saved = await setFn({
    auth: { uid: "userA" },
    data: { instanceId: `  ${VALID_ID}  `, apiToken: `  ${VALID_TOKEN}  ` },
  });
  assert.deepEqual(saved, {
    configured: true,
    mode: "custom",
    source: "userSecrets",
    instanceIdMasked: "****4567",
  });
  assert.equal(JSON.stringify(saved).includes(VALID_TOKEN), false);
  assert.equal(JSON.stringify(saved).includes(VALID_ID), false);
  assert.equal(db.store.userSecrets.userA.userId, "userA");
  assert.equal(db.store.userSecrets.userA.greenApiInstanceId, VALID_ID);
  assert.equal(db.store.userSecrets.userA.greenApiToken, VALID_TOKEN);
  assert.equal(db.store.users.userA, undefined); // Never writes to users/{uid}

  // Update
  const updated = await setFn({
    auth: { uid: "userA" },
    data: { instanceId: UPDATED_ID, apiToken: UPDATED_TOKEN },
  });
  assert.deepEqual(updated, {
    configured: true,
    mode: "custom",
    source: "userSecrets",
    instanceIdMasked: "****4321",
  });

  // Status check returns masked only
  const status = await getFn({ auth: { uid: "userA" }, data: {} });
  assert.deepEqual(status, {
    configured: true,
    mode: "custom",
    source: "userSecrets",
    instanceIdMasked: "****4321",
    legacyPresent: false,
  });
  assert.equal(JSON.stringify(status).includes(UPDATED_TOKEN), false);

  // User B cannot see User A's config
  const userBStatus = await getFn({ auth: { uid: "userB" }, data: {} });
  assert.equal(userBStatus.configured, false);
  assert.equal(userBStatus.mode, "global");

  // Clear deletes userSecrets/{uid}
  const cleared = await clearFn({ auth: { uid: "userA" }, data: {} });
  assert.deepEqual(cleared, {
    cleared: true,
    configured: false,
    mode: "global",
    instanceIdMasked: null,
    legacyPresent: false,
  });
  assert.equal(db.store.userSecrets.userA, undefined);

  // Ensure zero raw tokens or full instance IDs entered logs
  const serializedLogs = JSON.stringify(logger.logs);
  for (const secret of [VALID_TOKEN, UPDATED_TOKEN, VALID_ID, UPDATED_ID]) {
    assert.equal(serializedLogs.includes(secret), false, `leaked into logs: ${secret}`);
  }
});

test("getWhatsAppConfigStatus and clearWhatsAppConfig preserve legacy users/{uid} fields and never return raw values", async () => {
  const legacyToken = "legacy_user_doc_token_secret";
  const db = createMockDb({
    userSecrets: {
      userA: {
        userId: "userA",
        greenApiInstanceId: UPDATED_ID,
        greenApiToken: UPDATED_TOKEN,
      },
      corruptOwner: {
        userId: "someoneElse",
        greenApiInstanceId: VALID_ID,
        greenApiToken: VALID_TOKEN,
      },
    },
    users: {
      userA: {
        uid: "userA",
        greenApiInstanceId: VALID_ID,
        greenApiToken: legacyToken,
      },
    },
  });
  const logger = createMockLogger();
  const getFn = createGetWhatsAppConfigStatusHandler({ db, logger, HttpsErrorImpl: MockHttpsError });
  const clearFn = createClearWhatsAppConfigHandler({ db, logger, HttpsErrorImpl: MockHttpsError });

  // Cross-owner userSecrets doc rejected
  await assert.rejects(
    () => getFn({ auth: { uid: "corruptOwner" }, data: {} }),
    (e) => e.code === "permission-denied"
  );

  // Clearing removes userSecrets/userA but preserves legacy users/userA and reports masked legacy status
  const cleared = await clearFn({ auth: { uid: "userA" }, data: {} });
  assert.equal(cleared.cleared, true);
  assert.equal(cleared.source, "legacy_users_doc");
  assert.equal(cleared.instanceIdMasked, "****4567");
  assert.equal(cleared.legacyPresent, true);
  assert.equal(JSON.stringify(cleared).includes(legacyToken), false);
  assert.equal(JSON.stringify(cleared).includes(VALID_ID), false);
  assert.equal(db.store.userSecrets.userA, undefined);
  assert.equal(db.store.users.userA.greenApiToken, legacyToken); // Legacy field NOT auto-deleted

  // Subsequent status check returns masked legacy status without exposing token
  const afterClear = await getFn({ auth: { uid: "userA" }, data: {} });
  assert.equal(afterClear.source, "legacy_users_doc");
  assert.equal(afterClear.instanceIdMasked, "****4567");
  assert.equal(afterClear.legacyPresent, true);
  assert.equal(JSON.stringify(afterClear).includes(legacyToken), false);
});

test("setWhatsAppConfig redacts token from Firestore write error logs", async () => {
  const logger = createMockLogger();
  const failingDb = {
    collection() {
      return {
        doc() {
          return {
            async set() {
              throw new Error(`Write failed containing ${VALID_TOKEN}`);
            },
          };
        },
      };
    },
  };
  const setFn = createSetWhatsAppConfigHandler({
    db: failingDb,
    serverTimestamp: () => "NOW",
    logger,
    HttpsErrorImpl: MockHttpsError,
  });

  await assert.rejects(
    () => setFn({ auth: { uid: "userA" }, data: { instanceId: VALID_ID, apiToken: VALID_TOKEN } }),
    (e) => e.code === "internal" && !e.message.includes(VALID_TOKEN)
  );
  assert.equal(JSON.stringify(logger.logs).includes(VALID_TOKEN), false);
});
