const test = require("node:test");
const assert = require("node:assert/strict");
const { initializeApp, deleteApp } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");

const {
  REMINDERS_COLLECTION,
  EVENTS_COLLECTION,
  VOICE_CALL_CLAIMS_COLLECTION,
  createAcknowledgeReminderHandler,
} = require("../reminderAcknowledgement");

const PROJECT_ID = "demo-eventflow";
const ALICE_UID = "alice_ack_test";
const BOB_UID = "bob_ack_test";

class MockHttpsError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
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

let app;
let db;
const trackedPaths = new Set();

function track(col, id) {
  trackedPaths.add(`${col}/${id}`);
  return db.collection(col).doc(id);
}

async function seedEvent(id, overrides = {}) {
  const ref = track(EVENTS_COLLECTION, id);
  await ref.set({
    userId: ALICE_UID,
    title: "Doctor Appointment",
    notes: "Bring lab report",
    reminderStatus: "whatsapp_sent",
    ...overrides,
  });
  return ref;
}

async function seedReminder(id, overrides = {}) {
  const ref = track(REMINDERS_COLLECTION, id);
  await ref.set({
    userId: ALICE_UID,
    eventId: null,
    eventTitle: "Doctor Appointment",
    mobileNumber: "+919876543210",
    whatsappStatus: "sent",
    whatsappReadStatus: "unknown",
    whatsappInstanceId: "1101234567",
    whatsappMessageId: "MSG_TEST_001",
    voiceCallStatus: "pending",
    seenOnWebsite: false,
    ...overrides,
  });
  return ref;
}

test.before(() => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) {
    throw new Error(
      "Safety check failed: FIRESTORE_EMULATOR_HOST is not set. Run this test inside the demo-eventflow Firestore Emulator."
    );
  }
  app = initializeApp({ projectId: PROJECT_ID }, `ack-test-${Date.now()}`);
  db = getFirestore(app);
});

test.afterEach(async () => {
  for (const docPath of trackedPaths) {
    await db.doc(docPath).delete().catch(() => {});
  }
  trackedPaths.clear();
});

test.after(async () => {
  if (app) {
    await deleteApp(app);
  }
});

function makeHandler(logger = createMockLogger()) {
  return {
    logger,
    fn: createAcknowledgeReminderHandler({
      db,
      serverTimestamp: () => FieldValue.serverTimestamp(),
      logger,
      HttpsErrorImpl: MockHttpsError,
    }),
  };
}

test("rejects unauthenticated requests and invalid auth UIDs", async () => {
  const { fn } = makeHandler();
  await assert.rejects(
    () => fn({ auth: null, data: { reminderId: "rem_1" } }),
    (e) => e.code === "unauthenticated"
  );
  await assert.rejects(
    () => fn({ auth: {}, data: { reminderId: "rem_1" } }),
    (e) => e.code === "unauthenticated"
  );
  await assert.rejects(
    () => fn({ auth: { uid: "../other" }, data: { reminderId: "rem_1" } }),
    (e) => e.code === "unauthenticated"
  );
});

test("rejects client-supplied UID spoofing, unexpected fields, and malformed reminderId", async () => {
  const { fn } = makeHandler();

  await assert.rejects(
    () => fn({ auth: { uid: ALICE_UID }, data: { reminderId: "rem_1", userId: BOB_UID } }),
    (e) => e.code === "permission-denied"
  );
  await assert.rejects(
    () => fn({ auth: { uid: ALICE_UID }, data: { reminderId: "rem_1", uid: BOB_UID } }),
    (e) => e.code === "permission-denied"
  );
  await assert.rejects(
    () => fn({ auth: { uid: ALICE_UID }, data: { reminderId: "rem_1", userId: ALICE_UID } }),
    (e) => e.code === "invalid-argument"
  );
  await assert.rejects(
    () => fn({ auth: { uid: ALICE_UID }, data: { reminderId: "rem_1", eventId: "evt_1" } }),
    (e) => e.code === "invalid-argument"
  );
  await assert.rejects(
    () => fn({ auth: { uid: ALICE_UID }, data: { reminderId: "rem_1", voiceCallStatus: "skipped" } }),
    (e) => e.code === "invalid-argument"
  );

  for (const badPayload of [
    null,
    undefined,
    [],
    "rem_1",
    {},
    { reminderId: "" },
    { reminderId: 123 },
    { reminderId: "../other" },
    { reminderId: "a/b" },
    { reminderId: " rem_1 " },
    { reminderId: "a".repeat(129) },
  ]) {
    await assert.rejects(
      () => fn({ auth: { uid: ALICE_UID }, data: badPayload }),
      (e) => e.code === "invalid-argument"
    );
  }
});

test("ownership: blocks acknowledging foreign reminder and returns non-disclosing not-found", async () => {
  const bobEventRef = await seedEvent("evt_bob_1", { userId: BOB_UID, reminderStatus: "whatsapp_sent" });
  const bobRemRef = await seedReminder("rem_bob_1", { userId: BOB_UID, eventId: "evt_bob_1" });
  const { fn } = makeHandler();

  let foreignErr;
  let missingErr;
  try {
    await fn({ auth: { uid: ALICE_UID }, data: { reminderId: "rem_bob_1" } });
  } catch (err) {
    foreignErr = err;
  }
  try {
    await fn({ auth: { uid: ALICE_UID }, data: { reminderId: "rem_does_not_exist" } });
  } catch (err) {
    missingErr = err;
  }

  assert.equal(foreignErr?.code, "not-found");
  assert.equal(missingErr?.code, "not-found");
  assert.equal(foreignErr?.message, missingErr?.message);

  // Confirm zero mutations to Bob's reminder or event
  const bobRem = (await bobRemRef.get()).data();
  const bobEvt = (await bobEventRef.get()).data();
  assert.equal(bobRem.voiceCallStatus, "pending");
  assert.equal(bobRem.seenOnWebsite, false);
  assert.equal(bobEvt.reminderStatus, "whatsapp_sent");
});

test("parent Event policy: deleted Event allows cancelling own pending call; foreign/malformed Event aborts safely", async () => {
  const remMissingEventRef = await seedReminder("rem_missing_evt", {
    userId: ALICE_UID,
    eventId: "evt_missing",
  });
  const foreignEventRef = await seedEvent("evt_foreign", {
    userId: BOB_UID,
    reminderStatus: "whatsapp_sent",
  });
  const remMismatchedEventRef = await seedReminder("rem_mismatch_evt", {
    userId: ALICE_UID,
    eventId: "evt_foreign",
  });
  const remMalformedEventRef = await seedReminder("rem_bad_evt_id", {
    userId: ALICE_UID,
    eventId: "../evil",
  });

  const { fn } = makeHandler();

  // Deleted parent Event: owner may still cancel their pending reminder
  const deletedRes = await fn({ auth: { uid: ALICE_UID }, data: { reminderId: "rem_missing_evt" } });
  assert.deepEqual(deletedRes, {
    acknowledged: true,
    cancelled: true,
    alreadyAcknowledged: false,
    status: "cancelled",
    voiceCallStatus: "skipped",
  });
  assert.equal((await remMissingEventRef.get()).data().voiceCallStatus, "skipped");
  assert.equal((await remMissingEventRef.get()).data().seenOnWebsite, true);

  // Foreign parent Event: uniform non-disclosing not-found, zero writes
  await assert.rejects(
    () => fn({ auth: { uid: ALICE_UID }, data: { reminderId: "rem_mismatch_evt" } }),
    (e) => e.code === "not-found"
  );
  // Malformed eventId: failed-precondition, zero writes
  await assert.rejects(
    () => fn({ auth: { uid: ALICE_UID }, data: { reminderId: "rem_bad_evt_id" } }),
    (e) => e.code === "failed-precondition"
  );

  assert.equal((await remMismatchedEventRef.get()).data().voiceCallStatus, "pending");
  assert.equal((await remMismatchedEventRef.get()).data().seenOnWebsite, false);
  assert.equal((await remMalformedEventRef.get()).data().voiceCallStatus, "pending");
  assert.equal((await foreignEventRef.get()).data().reminderStatus, "whatsapp_sent");
});

test("cancels pending voice call atomically, updates parent Event, preserves unrelated fields, and omits sensitive fields", async () => {
  const evtRef = await seedEvent("evt_alice_1", {
    userId: ALICE_UID,
    title: "Board Meeting",
    notes: "Q1 deck",
    reminderStatus: "whatsapp_sent",
  });
  const remRef = await seedReminder("rem_alice_1", {
    userId: ALICE_UID,
    eventId: "evt_alice_1",
    whatsappStatus: "sent",
    whatsappReadStatus: "delivered",
    voiceCallStatus: "pending",
    seenOnWebsite: false,
  });

  const { fn, logger } = makeHandler();
  const result = await fn({ auth: { uid: ALICE_UID }, data: { reminderId: "rem_alice_1" } });

  assert.deepEqual(result, {
    acknowledged: true,
    cancelled: true,
    alreadyAcknowledged: false,
    status: "cancelled",
    voiceCallStatus: "skipped",
  });

  // Verify response contains no sensitive fields
  const serialized = JSON.stringify(result);
  for (const forbidden of ["+919876543210", "MSG_TEST_001", "1101234567", ALICE_UID, "evt_alice_1"]) {
    assert.equal(serialized.includes(forbidden), false);
  }

  // Verify Firestore updates and preserved fields
  const rem = (await remRef.get()).data();
  const evt = (await evtRef.get()).data();
  assert.equal(rem.whatsappReadStatus, "read");
  assert.equal(rem.voiceCallStatus, "skipped");
  assert.equal(rem.seenOnWebsite, true);
  assert.ok(rem.whatsappStatusUpdatedAt);
  assert.equal(rem.whatsappStatus, "sent");
  assert.equal(rem.whatsappMessageId, "MSG_TEST_001");
  assert.equal(rem.whatsappInstanceId, "1101234567");
  assert.equal(rem.mobileNumber, "+919876543210");
  assert.equal(evt.reminderStatus, "whatsapp_read");
  assert.equal(evt.title, "Board Meeting");
  assert.equal(evt.notes, "Q1 deck");
  assert.equal(logger.logs.length, 1);

  // Repeat call is idempotent and does not falsely claim another cancellation
  const prevUpdatedAt = rem.whatsappStatusUpdatedAt.toMillis();
  const repeat = await fn({ auth: { uid: ALICE_UID }, data: { reminderId: "rem_alice_1" } });
  assert.deepEqual(repeat, {
    acknowledged: true,
    cancelled: false,
    alreadyAcknowledged: true,
    status: "already_acknowledged",
    voiceCallStatus: "skipped",
  });
  const remAfter = (await remRef.get()).data();
  assert.equal(remAfter.whatsappStatusUpdatedAt.toMillis(), prevUpdatedAt);
});

test("handles pending call without eventId, webhook-skipped reminder, and failed/pending WhatsApp status", async () => {
  const noEventRemRef = await seedReminder("rem_no_evt", { eventId: null, whatsappStatus: "failed" });
  const webhookSkippedRef = await seedReminder("rem_wh_skipped", {
    eventId: null,
    whatsappStatus: "sent",
    whatsappReadStatus: "read",
    voiceCallStatus: "skipped",
    seenOnWebsite: false,
  });
  const { fn } = makeHandler();

  const res1 = await fn({ auth: { uid: ALICE_UID }, data: { reminderId: "rem_no_evt" } });
  assert.equal(res1.status, "cancelled");
  assert.equal(res1.cancelled, true);
  assert.equal((await noEventRemRef.get()).data().voiceCallStatus, "skipped");
  assert.equal((await noEventRemRef.get()).data().whatsappStatus, "failed");

  const res2 = await fn({ auth: { uid: ALICE_UID }, data: { reminderId: "rem_wh_skipped" } });
  assert.deepEqual(res2, {
    acknowledged: true,
    cancelled: false,
    alreadyAcknowledged: true,
    status: "already_acknowledged",
    voiceCallStatus: "skipped",
  });
  assert.equal((await webhookSkippedRef.get()).data().seenOnWebsite, true);
});

test("non-cancellable calling/dispatch_unknown/called/failed voice states and claim-doc guard never claim cancelled", async () => {
  const callingEvtRef = await seedEvent("evt_calling", { userId: ALICE_UID, reminderStatus: "whatsapp_sent" });
  const callingRemRef = await seedReminder("rem_calling", {
    eventId: "evt_calling",
    voiceCallStatus: "calling",
    seenOnWebsite: false,
  });
  const unknownRemRef = await seedReminder("rem_dispatch_unk", {
    voiceCallStatus: "dispatch_unknown",
    seenOnWebsite: false,
  });
  const { fn } = makeHandler();

  // M1: Claim exists with state === "claimed" and no dispatchStartedAt -> cancels atomically (including deleted parent Event)
  const claimedDeletedEvtRem = await seedReminder("rem_claimed_del_evt", {
    eventId: "evt_deleted_claimed",
    voiceCallStatus: "calling",
    seenOnWebsite: false,
  });
  await track(VOICE_CALL_CLAIMS_COLLECTION, "rem_claimed_del_evt").set({
    reminderId: "rem_claimed_del_evt",
    userId: ALICE_UID,
    eventId: "evt_deleted_claimed",
    claimToken: "tok_claimed_del",
    state: "claimed",
    dispatchStartedAt: null,
    leaseExpiresAt: new Date(Date.now() + 60_000),
  });
  const rClaimedDel = await fn({ auth: { uid: ALICE_UID }, data: { reminderId: "rem_claimed_del_evt" } });
  assert.deepEqual(rClaimedDel, {
    acknowledged: true,
    cancelled: true,
    alreadyAcknowledged: false,
    status: "cancelled",
    voiceCallStatus: "skipped",
  });
  assert.equal((await claimedDeletedEvtRem.get()).data().voiceCallStatus, "skipped");
  assert.equal(
    (await db.collection(VOICE_CALL_CLAIMS_COLLECTION).doc("rem_claimed_del_evt").get()).data().leaseExpiresAt,
    null
  );

  // M1: Claim exists with state === "claimed" and FOREIGN parent Event -> abort with non-disclosing not-found, zero writes
  const foreignEvtForClaim = await seedEvent("evt_foreign_claim", { userId: BOB_UID, reminderStatus: "whatsapp_sent" });
  const claimedForeignRem = await seedReminder("rem_claimed_foreign", {
    eventId: "evt_foreign_claim",
    voiceCallStatus: "calling",
    seenOnWebsite: false,
  });
  await track(VOICE_CALL_CLAIMS_COLLECTION, "rem_claimed_foreign").set({
    reminderId: "rem_claimed_foreign",
    userId: ALICE_UID,
    eventId: "evt_foreign_claim",
    claimToken: "tok_claimed_foreign",
    state: "claimed",
    dispatchStartedAt: null,
  });
  await assert.rejects(
    () => fn({ auth: { uid: ALICE_UID }, data: { reminderId: "rem_claimed_foreign" } }),
    (e) => e.code === "not-found"
  );
  assert.equal((await claimedForeignRem.get()).data().voiceCallStatus, "calling");
  assert.equal((await foreignEvtForClaim.get()).data().reminderStatus, "whatsapp_sent");

  // Defense-in-depth: pending status but claim doc already exists
  const claimGuardRef = await seedReminder("rem_claim_exists", {
    voiceCallStatus: "pending",
    seenOnWebsite: false,
  });
  await track(VOICE_CALL_CLAIMS_COLLECTION, "rem_claim_exists").set({
    reminderId: "rem_claim_exists",
    userId: ALICE_UID,
    claimToken: "tok_guard_test",
    state: "claimed",
  });

  const calledEvtRef = await seedEvent("evt_called", { userId: ALICE_UID, reminderStatus: "call_triggered" });
  const calledRemRef = await seedReminder("rem_called", {
    eventId: "evt_called",
    whatsappReadStatus: "delivered",
    voiceCallStatus: "called",
    voiceCallSid: "CA_MOCK_SID_001",
    seenOnWebsite: false,
  });
  const failedEvtRef = await seedEvent("evt_failed", { userId: ALICE_UID, reminderStatus: "call_failed" });
  const failedRemRef = await seedReminder("rem_failed", {
    eventId: "evt_failed",
    whatsappReadStatus: "unknown",
    voiceCallStatus: "failed",
    voiceCallErrorCode: "twilio_call_failed",
    seenOnWebsite: false,
  });

  const rc = await fn({ auth: { uid: ALICE_UID }, data: { reminderId: "rem_calling" } });
  assert.deepEqual(rc, {
    acknowledged: true,
    cancelled: false,
    alreadyAcknowledged: false,
    status: "already_dispatched",
    voiceCallStatus: "calling",
  });
  assert.equal((await callingRemRef.get()).data().voiceCallStatus, "calling");
  assert.equal((await callingEvtRef.get()).data().reminderStatus, "whatsapp_sent");

  const ru = await fn({ auth: { uid: ALICE_UID }, data: { reminderId: "rem_dispatch_unk" } });
  assert.deepEqual(ru, {
    acknowledged: true,
    cancelled: false,
    alreadyAcknowledged: false,
    status: "already_dispatched",
    voiceCallStatus: "dispatch_unknown",
  });
  assert.equal((await unknownRemRef.get()).data().voiceCallStatus, "dispatch_unknown");

  const rg = await fn({ auth: { uid: ALICE_UID }, data: { reminderId: "rem_claim_exists" } });
  assert.equal(rg.cancelled, false);
  assert.equal(rg.status, "already_dispatched");
  assert.equal((await claimGuardRef.get()).data().voiceCallStatus, "pending");

  const r1 = await fn({ auth: { uid: ALICE_UID }, data: { reminderId: "rem_called" } });
  assert.deepEqual(r1, {
    acknowledged: true,
    cancelled: false,
    alreadyAcknowledged: false,
    status: "already_dispatched",
    voiceCallStatus: "called",
  });
  const calledRem = (await calledRemRef.get()).data();
  assert.equal(calledRem.voiceCallStatus, "called");
  assert.equal(calledRem.whatsappReadStatus, "delivered");
  assert.equal(calledRem.voiceCallSid, "CA_MOCK_SID_001");
  assert.equal(calledRem.seenOnWebsite, true);
  assert.equal((await calledEvtRef.get()).data().reminderStatus, "call_triggered");

  // Repeat call on already dispatched reminder
  const r1b = await fn({ auth: { uid: ALICE_UID }, data: { reminderId: "rem_called" } });
  assert.equal(r1b.alreadyAcknowledged, true);
  assert.equal(r1b.cancelled, false);
  assert.equal(r1b.status, "already_dispatched");

  // Failed voice call state preserved too
  const r2 = await fn({ auth: { uid: ALICE_UID }, data: { reminderId: "rem_failed" } });
  assert.deepEqual(r2, {
    acknowledged: true,
    cancelled: false,
    alreadyAcknowledged: false,
    status: "already_dispatched",
    voiceCallStatus: "failed",
  });
  assert.equal((await failedRemRef.get()).data().voiceCallStatus, "failed");
  assert.equal((await failedRemRef.get()).data().whatsappReadStatus, "unknown");
  assert.equal((await failedEvtRef.get()).data().reminderStatus, "call_failed");
});

test("rejects unexpected or missing voiceCallStatus without mutating reminder", async () => {
  const remRef = await seedReminder("rem_unknown_state", { voiceCallStatus: "in_progress" });
  const { fn } = makeHandler();

  await assert.rejects(
    () => fn({ auth: { uid: ALICE_UID }, data: { reminderId: "rem_unknown_state" } }),
    (e) => e.code === "failed-precondition"
  );
  assert.equal((await remRef.get()).data().voiceCallStatus, "in_progress");
  assert.equal((await remRef.get()).data().seenOnWebsite, false);
});

test("concurrent acknowledgement requests serialize cleanly with exactly one cancellation", async () => {
  await seedEvent("evt_race", { userId: ALICE_UID, reminderStatus: "whatsapp_sent" });
  const remRef = await seedReminder("rem_race", { eventId: "evt_race", voiceCallStatus: "pending" });
  const { fn } = makeHandler();

  const [a, b] = await Promise.all([
    fn({ auth: { uid: ALICE_UID }, data: { reminderId: "rem_race" } }),
    fn({ auth: { uid: ALICE_UID }, data: { reminderId: "rem_race" } }),
  ]);

  const cancelledCount = [a, b].filter((r) => r.cancelled === true).length;
  const alreadyCount = [a, b].filter((r) => r.status === "already_acknowledged").length;
  assert.equal(cancelledCount, 1);
  assert.equal(alreadyCount, 1);
  assert.equal((await remRef.get()).data().voiceCallStatus, "skipped");
});

test("unexpected database errors are redacted in logs and return safe generic internal error", async () => {
  const logger = createMockLogger();
  const fakeDb = {
    collection: () => ({ doc: () => ({ path: "reminders/rem_err" }) }),
    runTransaction: async () => {
      throw new Error("Bearer secret_token_value_12345 failed");
    },
  };
  const fn = createAcknowledgeReminderHandler({
    db: fakeDb,
    serverTimestamp: () => "NOW",
    logger,
    HttpsErrorImpl: MockHttpsError,
  });

  await assert.rejects(
    () => fn({ auth: { uid: ALICE_UID }, data: { reminderId: "rem_err" } }),
    (e) => e.code === "internal" && e.message === "Failed to acknowledge reminder."
  );
  const serializedLogs = JSON.stringify(logger.logs);
  assert.equal(serializedLogs.includes("secret_token_value_12345"), false);
});
