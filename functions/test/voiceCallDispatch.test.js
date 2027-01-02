const test = require("node:test");
const assert = require("node:assert/strict");
const { initializeApp, deleteApp } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");

const {
  REMINDERS_COLLECTION,
  EVENTS_COLLECTION,
  VOICE_CALL_CLAIMS_COLLECTION,
  CLAIM_LEASE_MS,
  TWO_MINUTES_MS,
  isDefinitiveTwilioRejection,
  skipPendingVoiceCall,
  claimVoiceCallDispatch,
  markVoiceCallDispatching,
  recordLateTwilioCallSid,
  finalizeVoiceCallDispatch,
  reconcileExpiredVoiceCallClaims,
  processVoiceFallbackReminder,
} = require("../voiceCallDispatch");
const { createAcknowledgeReminderHandler } = require("../reminderAcknowledgement");

const PROJECT_ID = "demo-eventflow";
const ALICE_UID = "alice_dispatch_test";
const BOB_UID = "bob_dispatch_test";
const BASE_MS = Date.UTC(2027, 0, 2, 14, 0, 0);
const OLD_SENT_DATE = new Date(BASE_MS - TWO_MINUTES_MS - 60_000);

class MockHttpsError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function createLogger() {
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
const tracked = new Set();

function track(col, id) {
  tracked.add(`${col}/${id}`);
  return db.collection(col).doc(id);
}

async function seedEvent(id, overrides = {}) {
  const ref = track(EVENTS_COLLECTION, id);
  await ref.set({
    userId: ALICE_UID,
    title: "Dentist Visit",
    reminderStatus: "whatsapp_sent",
    ...overrides,
  });
  return ref;
}

async function seedReminder(id, overrides = {}) {
  const ref = track(REMINDERS_COLLECTION, id);
  track(VOICE_CALL_CLAIMS_COLLECTION, id);
  await ref.set({
    userId: ALICE_UID,
    eventId: null,
    personName: "Alice",
    eventTitle: "Dentist Visit",
    eventTime: "10:00",
    eventDescription: "",
    eventNotes: "",
    mobileNumber: "+919876543210",
    whatsappStatus: "sent",
    whatsappReadStatus: "delivered",
    whatsappSentAt: OLD_SENT_DATE,
    voiceCallStatus: "pending",
    seenOnWebsite: false,
    ...overrides,
  });
  return ref;
}

function makeTwilioConfig() {
  return {
    accountSid: "AC_MOCK_CONFIG_ONLY",
    authToken: "mock_twilio_token_secret",
    twilioPhone: "+15005550006",
  };
}

test.before(() => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) {
    throw new Error(
      "Safety check failed: FIRESTORE_EMULATOR_HOST is not set. Run inside demo-eventflow Firestore Emulator."
    );
  }
  app = initializeApp({ projectId: PROJECT_ID }, `dispatch-test-${Date.now()}`);
  db = getFirestore(app);
});

test.afterEach(async () => {
  for (const p of tracked) {
    await db.doc(p).delete().catch(() => {});
  }
  tracked.clear();
});

test.after(async () => {
  if (app) await deleteApp(app);
});

test("isDefinitiveTwilioRejection distinguishes HTTP 4xx rejections from ambiguous 408/5xx/network errors", () => {
  for (const status of [400, 401, 403, 404, 422, 429]) {
    assert.equal(isDefinitiveTwilioRejection({ status }), true);
  }
  for (const err of [
    { status: 408 },
    { status: 500 },
    { status: 502 },
    { status: 503 },
    { code: "ECONNRESET" },
    new Error("socket hang up"),
    null,
  ]) {
    assert.equal(isDefinitiveTwilioRejection(err), false);
  }
});

test("concurrency: two scheduler workers claiming the same reminder allow exactly one Twilio call", async () => {
  const evtRef = await seedEvent("evt_conc_1");
  const remRef = await seedReminder("rem_conc_1", { eventId: "evt_conc_1" });
  const logger = createLogger();
  let twilioCalls = 0;

  const runWorker = () =>
    processVoiceFallbackReminder({
      db,
      reminderId: "rem_conc_1",
      reminderSnapshotData: {
        userId: ALICE_UID,
        whatsappStatus: "sent",
        whatsappReadStatus: "delivered",
        whatsappSentAt: OLD_SENT_DATE,
        voiceCallStatus: "pending",
        seenOnWebsite: false,
      },
      nowMs: () => BASE_MS,
      getTwilioConfig: makeTwilioConfig,
      createTwilioCall: async () => {
        twilioCalls++;
        return { sid: "CA_MOCK_CONC_001" };
      },
      serverTimestamp: () => FieldValue.serverTimestamp(),
      logger,
    });

  const [r1, r2] = await Promise.all([runWorker(), runWorker()]);
  const called = [r1, r2].filter((r) => r.action === "called").length;
  const denied = [r1, r2].filter((r) => r.action === "claim_denied").length;
  assert.equal(twilioCalls, 1);
  assert.equal(called, 1);
  assert.equal(denied, 1);

  // Repeat invocation cannot re-claim or re-dispatch
  const r3 = await runWorker();
  assert.equal(r3.action, "claim_denied");
  assert.equal(twilioCalls, 1);

  const rem = (await remRef.get()).data();
  const evt = (await evtRef.get()).data();
  const claim = (await db.collection(VOICE_CALL_CLAIMS_COLLECTION).doc("rem_conc_1").get()).data();
  assert.equal(rem.voiceCallStatus, "called");
  assert.equal(rem.voiceCallSid, "CA_MOCK_CONC_001");
  // Claim token & lease metadata MUST stay exclusively in voiceCallClaims
  assert.equal("claimToken" in rem, false);
  assert.equal("voiceCallClaimToken" in rem, false);
  assert.equal("leaseExpiresAt" in rem, false);
  assert.equal(evt.reminderStatus, "call_triggered");
  assert.equal(claim.state, "called");
  assert.equal(claim.leaseExpiresAt, null);
});

test("race: acknowledgement before claim prevents dispatch; claim before acknowledgement prevents false cancellation", async () => {
  await seedEvent("evt_ack_first");
  await seedReminder("rem_ack_first", { eventId: "evt_ack_first" });
  const ackLogger = createLogger();
  const ackFn = createAcknowledgeReminderHandler({
    db,
    serverTimestamp: () => FieldValue.serverTimestamp(),
    logger: ackLogger,
    HttpsErrorImpl: MockHttpsError,
  });

  // Case 1: Acknowledgement commits first -> scheduler holds stale pending snapshot but MUST NOT call Twilio
  const ackRes1 = await ackFn({ auth: { uid: ALICE_UID }, data: { reminderId: "rem_ack_first" } });
  assert.equal(ackRes1.cancelled, true);

  let twilioCalled1 = false;
  const schedRes1 = await processVoiceFallbackReminder({
    db,
    reminderId: "rem_ack_first",
    reminderSnapshotData: {
      userId: ALICE_UID,
      whatsappStatus: "sent",
      whatsappReadStatus: "delivered",
      whatsappSentAt: OLD_SENT_DATE,
      voiceCallStatus: "pending",
      seenOnWebsite: false,
    },
    nowMs: () => BASE_MS,
    getTwilioConfig: makeTwilioConfig,
    createTwilioCall: async () => {
      twilioCalled1 = true;
      return { sid: "CA_SHOULD_NOT_FIRE" };
    },
    serverTimestamp: () => FieldValue.serverTimestamp(),
    logger: createLogger(),
  });
  assert.equal(twilioCalled1, false);
  assert.equal(schedRes1.action, "claim_denied");
  assert.equal(schedRes1.reason, "status_not_pending");

  // Case 2 (M1): Claim commits (dispatch NOT started) -> acknowledgement cancels atomically;
  // subsequent markVoiceCallDispatching aborts safely with zero Twilio calls, and reconciliation leaves it skipped.
  const evt2 = await seedEvent("evt_claim_first");
  const rem2 = await seedReminder("rem_claim_first", { eventId: "evt_claim_first" });
  const claim2 = await claimVoiceCallDispatch({
    db,
    reminderId: "rem_claim_first",
    expectedUserId: ALICE_UID,
    nowMs: BASE_MS,
    claimToken: "tok_claim_first",
  });
  assert.equal(claim2.claimed, true);

  const ackRes2 = await ackFn({ auth: { uid: ALICE_UID }, data: { reminderId: "rem_claim_first" } });
  assert.deepEqual(ackRes2, {
    acknowledged: true,
    cancelled: true,
    alreadyAcknowledged: false,
    status: "cancelled",
    voiceCallStatus: "skipped",
  });
  const markAfterAck = await markVoiceCallDispatching({
    db,
    reminderId: "rem_claim_first",
    claimToken: "tok_claim_first",
    nowMs: BASE_MS + 1000,
    serverTimestamp: () => FieldValue.serverTimestamp(),
  });
  assert.equal(markAfterAck.ok, false);
  assert.equal(markAfterAck.cancelled, true);
  assert.equal(markAfterAck.reason, "already_cancelled");

  const rem2Data = (await rem2.get()).data();
  const claim2Data = (await db.collection(VOICE_CALL_CLAIMS_COLLECTION).doc("rem_claim_first").get()).data();
  assert.equal(rem2Data.voiceCallStatus, "skipped");
  assert.equal(rem2Data.whatsappReadStatus, "read");
  assert.equal(rem2Data.seenOnWebsite, true);
  assert.equal(claim2Data.state, "skipped");
  assert.equal(claim2Data.outcome, "skipped");
  assert.equal(claim2Data.leaseExpiresAt, null);
  assert.equal((await evt2.get()).data().reminderStatus, "whatsapp_read");

  // Reconciler tick far past original lease MUST NOT convert skipped claim into dispatch_unknown
  const recAfterCancel = await reconcileExpiredVoiceCallClaims({
    db,
    nowMs: BASE_MS + CLAIM_LEASE_MS + 60_000,
    serverTimestamp: () => FieldValue.serverTimestamp(),
    logger: createLogger(),
  });
  assert.equal(recAfterCancel.reconciledCount, 0);
  assert.equal((await rem2.get()).data().voiceCallStatus, "skipped");
  assert.equal((await db.collection(VOICE_CALL_CLAIMS_COLLECTION).doc("rem_claim_first").get()).data().state, "skipped");

  // Case 3 (M1): Claim -> markVoiceCallDispatching -> acknowledgement MUST NOT falsely claim cancellation
  const evt3 = await seedEvent("evt_dispatch_first");
  const rem3 = await seedReminder("rem_dispatch_first", { eventId: "evt_dispatch_first" });
  const claim3 = await claimVoiceCallDispatch({
    db,
    reminderId: "rem_dispatch_first",
    expectedUserId: ALICE_UID,
    nowMs: BASE_MS,
    claimToken: "tok_dispatch_first",
  });
  assert.equal(claim3.claimed, true);
  const mark3 = await markVoiceCallDispatching({
    db,
    reminderId: "rem_dispatch_first",
    claimToken: "tok_dispatch_first",
    nowMs: BASE_MS + 500,
    serverTimestamp: () => FieldValue.serverTimestamp(),
  });
  assert.equal(mark3.ok, true);

  const ackRes3 = await ackFn({ auth: { uid: ALICE_UID }, data: { reminderId: "rem_dispatch_first" } });
  assert.deepEqual(ackRes3, {
    acknowledged: true,
    cancelled: false,
    alreadyAcknowledged: false,
    status: "already_dispatched",
    voiceCallStatus: "calling",
  });
  const claim3Data = (await db.collection(VOICE_CALL_CLAIMS_COLLECTION).doc("rem_dispatch_first").get()).data();
  assert.equal(claim3Data.state, "dispatching");
  assert.ok(claim3Data.dispatchStartedAt);
  assert.equal((await rem3.get()).data().voiceCallStatus, "calling");
  assert.equal((await rem3.get()).data().seenOnWebsite, true);
  assert.equal((await evt3.get()).data().reminderStatus, "whatsapp_sent");

  // Case 4 (M1): External seenOnWebsite before markVoiceCallDispatching finalizes both docs to skipped (no lease leak)
  const evt4 = await seedEvent("evt_seen_abort");
  const rem4 = await seedReminder("rem_seen_abort", { eventId: "evt_seen_abort" });
  const claim4 = await claimVoiceCallDispatch({
    db,
    reminderId: "rem_seen_abort",
    expectedUserId: ALICE_UID,
    nowMs: BASE_MS,
    claimToken: "tok_seen_abort",
  });
  assert.equal(claim4.claimed, true);
  await rem4.update({ seenOnWebsite: true });
  const mark4 = await markVoiceCallDispatching({
    db,
    reminderId: "rem_seen_abort",
    claimToken: "tok_seen_abort",
    nowMs: BASE_MS + 500,
    serverTimestamp: () => FieldValue.serverTimestamp(),
  });
  assert.equal(mark4.ok, false);
  assert.equal(mark4.cancelled, true);
  assert.equal(mark4.reason, "reminder_read_or_seen");
  assert.equal((await rem4.get()).data().voiceCallStatus, "skipped");
  assert.equal((await evt4.get()).data().reminderStatus, "whatsapp_read");
  const claim4Data = (await db.collection(VOICE_CALL_CLAIMS_COLLECTION).doc("rem_seen_abort").get()).data();
  assert.equal(claim4Data.state, "skipped");
  assert.equal(claim4Data.leaseExpiresAt, null);

  // Case 5 (M1): Concurrent acknowledgeReminder and markVoiceCallDispatching serialize cleanly
  await seedEvent("evt_conc_ack_mark");
  const rem5 = await seedReminder("rem_conc_ack_mark", { eventId: "evt_conc_ack_mark" });
  await claimVoiceCallDispatch({
    db,
    reminderId: "rem_conc_ack_mark",
    expectedUserId: ALICE_UID,
    nowMs: BASE_MS,
    claimToken: "tok_conc_ack_mark",
  });
  const [cAck, cMark] = await Promise.all([
    ackFn({ auth: { uid: ALICE_UID }, data: { reminderId: "rem_conc_ack_mark" } }),
    markVoiceCallDispatching({
      db,
      reminderId: "rem_conc_ack_mark",
      claimToken: "tok_conc_ack_mark",
      nowMs: BASE_MS + 500,
      serverTimestamp: () => FieldValue.serverTimestamp(),
    }),
  ]);
  assert.notEqual(cAck.cancelled, cMark.ok);
  const rem5Final = (await rem5.get()).data();
  const claim5Final = (await db.collection(VOICE_CALL_CLAIMS_COLLECTION).doc("rem_conc_ack_mark").get()).data();
  if (cAck.cancelled) {
    assert.equal(rem5Final.voiceCallStatus, "skipped");
    assert.equal(claim5Final.state, "skipped");
    assert.equal(claim5Final.leaseExpiresAt, null);
  } else {
    assert.equal(rem5Final.voiceCallStatus, "calling");
    assert.equal(claim5Final.state, "dispatching");
    assert.ok(claim5Final.dispatchStartedAt);
  }
});

test("stale worker cannot overwrite skipped state or newer claim finalization", async () => {
  const evtRef = await seedEvent("evt_stale");
  const remRef = await seedReminder("rem_stale", { eventId: "evt_stale" });
  const claim = await claimVoiceCallDispatch({
    db,
    reminderId: "rem_stale",
    expectedUserId: ALICE_UID,
    nowMs: BASE_MS,
    claimToken: "tok_real_worker",
  });
  assert.equal(claim.claimed, true);

  // Wrong claim token rejected
  const wrongToken = await finalizeVoiceCallDispatch({
    db,
    reminderId: "rem_stale",
    claimToken: "tok_wrong_worker",
    outcome: "called",
    callSid: "CA_WRONG",
    nowMs: BASE_MS + 1000,
    serverTimestamp: () => FieldValue.serverTimestamp(),
  });
  assert.equal(wrongToken.finalized, false);
  assert.equal(wrongToken.lostClaim, true);

  // Simulate state already changed to skipped externally
  await remRef.update({ voiceCallStatus: "skipped" });
  const overwriteSkipped = await finalizeVoiceCallDispatch({
    db,
    reminderId: "rem_stale",
    claimToken: "tok_real_worker",
    outcome: "called",
    callSid: "CA_LATE",
    nowMs: BASE_MS + 2000,
    serverTimestamp: () => FieldValue.serverTimestamp(),
  });
  assert.equal(overwriteSkipped.finalized, false);
  assert.equal(overwriteSkipped.lostClaim, true);
  assert.equal((await remRef.get()).data().voiceCallStatus, "skipped");
  assert.equal((await evtRef.get()).data().reminderStatus, "whatsapp_sent");
});

test("failure recovery: expired claim reconciles to dispatch_unknown without re-dispatch, and stale finalization fails safely", async () => {
  const evtRef = await seedEvent("evt_expire");
  const remRef = await seedReminder("rem_expire", { eventId: "evt_expire" });
  const logger = createLogger();

  const claim = await claimVoiceCallDispatch({
    db,
    reminderId: "rem_expire",
    expectedUserId: ALICE_UID,
    nowMs: BASE_MS,
    leaseMs: CLAIM_LEASE_MS,
    claimToken: "tok_crashed",
  });
  assert.equal(claim.claimed, true);

  // Worker pauses until after lease expiry; markVoiceCallDispatching MUST abort before Twilio
  const aborted = await markVoiceCallDispatching({
    db,
    reminderId: "rem_expire",
    claimToken: "tok_crashed",
    nowMs: BASE_MS + CLAIM_LEASE_MS + 1000,
  });
  assert.equal(aborted.ok, false);
  assert.equal(aborted.reason, "claim_lease_expired");

  // Reconciler marks expired claim dispatch_unknown
  const rec = await reconcileExpiredVoiceCallClaims({
    db,
    nowMs: BASE_MS + CLAIM_LEASE_MS + 5000,
    logger,
  });
  assert.equal(rec.reconciledCount, 1);

  const rem = (await remRef.get()).data();
  const evt = (await evtRef.get()).data();
  const claimDoc = (await db.collection(VOICE_CALL_CLAIMS_COLLECTION).doc("rem_expire").get()).data();
  assert.equal(rem.voiceCallStatus, "dispatch_unknown");
  assert.equal(evt.reminderStatus, "call_dispatch_unknown");
  assert.equal(claimDoc.state, "dispatch_unknown");
  assert.equal(claimDoc.leaseExpiresAt, null);

  // Late stale worker trying to finalize MUST lose claim
  const lateFin = await finalizeVoiceCallDispatch({
    db,
    reminderId: "rem_expire",
    claimToken: "tok_crashed",
    outcome: "called",
    callSid: "CA_LATE_AFTER_EXPIRE",
    nowMs: BASE_MS + CLAIM_LEASE_MS + 6000,
    serverTimestamp: () => FieldValue.serverTimestamp(),
  });
  assert.equal(lateFin.finalized, false);
  assert.equal(lateFin.lostClaim, true);
  assert.equal((await remRef.get()).data().voiceCallStatus, "dispatch_unknown");

  // Subsequent scheduler tick cannot re-dispatch
  let retried = false;
  const retryRes = await processVoiceFallbackReminder({
    db,
    reminderId: "rem_expire",
    reminderSnapshotData: {
      userId: ALICE_UID,
      whatsappStatus: "sent",
      whatsappReadStatus: "delivered",
      whatsappSentAt: OLD_SENT_DATE,
      voiceCallStatus: "pending",
      seenOnWebsite: false,
    },
    nowMs: () => BASE_MS + CLAIM_LEASE_MS + 10_000,
    getTwilioConfig: makeTwilioConfig,
    createTwilioCall: async () => {
      retried = true;
      return { sid: "CA_DUP" };
    },
    serverTimestamp: () => FieldValue.serverTimestamp(),
    logger,
  });
  assert.equal(retried, false);
  assert.equal(retryRes.action, "claim_denied");
  assert.equal(retryRes.reason, "already_claimed");
});

test("Twilio definitive rejection -> failed; ambiguous error -> dispatch_unknown; finalization failure leaves claim active for reconciliation", async () => {
  // Definitive HTTP 400
  const evtFail = await seedEvent("evt_def_fail");
  const remFail = await seedReminder("rem_def_fail", { eventId: "evt_def_fail" });
  const rFail = await processVoiceFallbackReminder({
    db,
    reminderId: "rem_def_fail",
    reminderSnapshotData: {
      userId: ALICE_UID,
      whatsappStatus: "sent",
      whatsappReadStatus: "delivered",
      whatsappSentAt: OLD_SENT_DATE,
      voiceCallStatus: "pending",
    },
    nowMs: () => BASE_MS,
    getTwilioConfig: makeTwilioConfig,
    createTwilioCall: async () => {
      const err = new Error("Invalid To phone");
      err.status = 400;
      err.code = 21211;
      throw err;
    },
    serverTimestamp: () => FieldValue.serverTimestamp(),
    logger: createLogger(),
  });
  assert.equal(rFail.action, "failed");
  assert.equal((await remFail.get()).data().voiceCallStatus, "failed");
  assert.equal((await evtFail.get()).data().reminderStatus, "call_failed");

  // Ambiguous network error -> dispatch_unknown
  const evtAmb = await seedEvent("evt_ambig");
  const remAmb = await seedReminder("rem_ambig", { eventId: "evt_ambig" });
  const rAmb = await processVoiceFallbackReminder({
    db,
    reminderId: "rem_ambig",
    reminderSnapshotData: {
      userId: ALICE_UID,
      whatsappStatus: "sent",
      whatsappReadStatus: "delivered",
      whatsappSentAt: OLD_SENT_DATE,
      voiceCallStatus: "pending",
    },
    nowMs: () => BASE_MS,
    getTwilioConfig: makeTwilioConfig,
    createTwilioCall: async () => {
      throw new Error("ETIMEDOUT waiting for Twilio response");
    },
    serverTimestamp: () => FieldValue.serverTimestamp(),
    logger: createLogger(),
  });
  assert.equal(rAmb.action, "dispatch_unknown");
  assert.equal((await remAmb.get()).data().voiceCallStatus, "dispatch_unknown");
  assert.equal((await evtAmb.get()).data().reminderStatus, "call_dispatch_unknown");

  // Twilio accepts call, Firestore finalization fails -> leaves claim dispatching AND durably records late callSid
  const remFinRef = await seedReminder("rem_fin_err");
  const logger = createLogger();
  let finalizeAttempt = false;
  const origRunTx = db.runTransaction.bind(db);
  const wrappedDb = {
    collection: (name) => db.collection(name),
    runTransaction: async (fn) => {
      if (finalizeAttempt) {
        finalizeAttempt = false;
        throw new Error("Simulated Firestore write failure");
      }
      return origRunTx(fn);
    },
  };
  let finErrCalls = 0;
  const rFinErr = await processVoiceFallbackReminder({
    db: wrappedDb,
    reminderId: "rem_fin_err",
    reminderSnapshotData: {
      userId: ALICE_UID,
      whatsappStatus: "sent",
      whatsappReadStatus: "delivered",
      whatsappSentAt: OLD_SENT_DATE,
      voiceCallStatus: "pending",
    },
    nowMs: () => BASE_MS,
    getTwilioConfig: makeTwilioConfig,
    createTwilioCall: async () => {
      finErrCalls++;
      finalizeAttempt = true;
      return { sid: "CA_CREATED_NO_FINALIZE" };
    },
    serverTimestamp: () => FieldValue.serverTimestamp(),
    logger,
  });
  assert.equal(rFinErr.action, "finalization_failed");
  assert.equal(rFinErr.callSid, "CA_CREATED_NO_FINALIZE");
  assert.equal(finErrCalls, 1);
  const claimState = (await db.collection(VOICE_CALL_CLAIMS_COLLECTION).doc("rem_fin_err").get()).data();
  assert.equal(claimState.state, "dispatching");
  assert.equal(claimState.reconciliationCallSid, "CA_CREATED_NO_FINALIZE");
  assert.equal(claimState.lateOutcome, "called");
  assert.ok(claimState.reconciliationRecordedAt);
  assert.equal("reconciliationCallSid" in (await remFinRef.get()).data(), false);
  assert.ok(logger.logs.some((l) => l.meta?.event === "twilio_finalization_failed"));

  // Next reconciliation tick moves expired dispatching claim to dispatch_unknown & preserves reconciliationCallSid
  const recDisp = await reconcileExpiredVoiceCallClaims({
    db,
    nowMs: BASE_MS + CLAIM_LEASE_MS + 5000,
    serverTimestamp: () => FieldValue.serverTimestamp(),
    logger,
  });
  assert.equal(recDisp.reconciledCount, 1);
  const claimAfterRec = (await db.collection(VOICE_CALL_CLAIMS_COLLECTION).doc("rem_fin_err").get()).data();
  const remAfterRec = (await remFinRef.get()).data();
  assert.equal(claimAfterRec.state, "dispatch_unknown");
  assert.equal(claimAfterRec.reconciliationCallSid, "CA_CREATED_NO_FINALIZE");
  assert.equal(claimAfterRec.reconciliationReason, "lease_expired");
  assert.equal(claimAfterRec.leaseExpiresAt, null);
  assert.equal(remAfterRec.voiceCallStatus, "dispatch_unknown");
  assert.ok(remAfterRec.voiceCallAttemptAt);

  // Full M2 scenario: lease expires during active Twilio request -> late callSid persisted durably, dispatch_unknown preserved
  const evtLate = await seedEvent("evt_late_durable");
  const remLate = await seedReminder("rem_late_durable", { eventId: "evt_late_durable" });
  const lateLogger = createLogger();
  let clockMs = BASE_MS;
  let lateCalls = 0;
  const rLate = await processVoiceFallbackReminder({
    db,
    reminderId: "rem_late_durable",
    reminderSnapshotData: {
      userId: ALICE_UID,
      whatsappStatus: "sent",
      whatsappReadStatus: "delivered",
      whatsappSentAt: OLD_SENT_DATE,
      voiceCallStatus: "pending",
    },
    nowMs: () => clockMs,
    getTwilioConfig: makeTwilioConfig,
    createTwilioCall: async () => {
      lateCalls++;
      clockMs = BASE_MS + CLAIM_LEASE_MS + 5000;
      await reconcileExpiredVoiceCallClaims({
        db,
        nowMs: clockMs,
        serverTimestamp: () => FieldValue.serverTimestamp(),
        logger: lateLogger,
      });
      return { sid: "CA_LATE_DURABLE_001" };
    },
    serverTimestamp: () => FieldValue.serverTimestamp(),
    logger: lateLogger,
  });
  assert.equal(rLate.action, "claim_lost");
  assert.equal(lateCalls, 1);
  const lateClaim = (await db.collection(VOICE_CALL_CLAIMS_COLLECTION).doc("rem_late_durable").get()).data();
  const lateRemData = (await remLate.get()).data();
  assert.equal(lateClaim.state, "dispatch_unknown");
  assert.equal(lateClaim.reconciliationCallSid, "CA_LATE_DURABLE_001");
  assert.equal(lateClaim.lateOutcome, "called");
  assert.equal(lateClaim.reconciliationReason, "lease_expired");
  assert.equal(lateRemData.voiceCallStatus, "dispatch_unknown");
  assert.equal("reconciliationCallSid" in lateRemData, false);
  assert.equal((await evtLate.get()).data().reminderStatus, "call_dispatch_unknown");
  assert.ok(
    lateLogger.logs.some(
      (l) => l.meta?.event === "twilio_finalization_claim_lost" && l.meta?.callSid === "CA_LATE_DURABLE_001"
    )
  );

  // Rogue claim token cannot record reconciliation metadata; missing claim returns safe failure
  const rogueRec = await recordLateTwilioCallSid({
    db,
    reminderId: "rem_late_durable",
    claimToken: "wrong_token",
    callSid: "CA_ROGUE",
    nowMs: clockMs + 1000,
  });
  assert.equal(rogueRec.recorded, false);
  assert.equal(rogueRec.reason, "claim_token_mismatch");
  assert.equal((await db.collection(VOICE_CALL_CLAIMS_COLLECTION).doc("rem_late_durable").get()).data().reconciliationCallSid, "CA_LATE_DURABLE_001");

  const missingRec = await recordLateTwilioCallSid({
    db,
    reminderId: "rem_never_existed",
    claimToken: "tok",
    callSid: "CA_MISS",
    nowMs: clockMs + 1000,
  });
  assert.equal(missingRec.recorded, false);
  assert.equal(missingRec.reason, "claim_missing");
});

test("ownership and live-read skipping protect foreign resources and preserve existing read behavior", async () => {
  const bobEvt = await seedEvent("evt_bob_guard", { userId: BOB_UID, reminderStatus: "whatsapp_sent" });
  const aliceRemBadEvt = await seedReminder("rem_alice_bad_evt", {
    userId: ALICE_UID,
    eventId: "evt_bob_guard",
  });

  // Foreign expectedUserId cannot claim
  const denied = await claimVoiceCallDispatch({
    db,
    reminderId: "rem_alice_bad_evt",
    expectedUserId: BOB_UID,
    nowMs: BASE_MS,
  });
  assert.equal(denied.claimed, false);
  assert.equal(denied.reason, "owner_mismatch");

  // Alice's reminder referencing Bob's event cannot mutate Bob's event on finalization
  const claim = await claimVoiceCallDispatch({
    db,
    reminderId: "rem_alice_bad_evt",
    expectedUserId: ALICE_UID,
    nowMs: BASE_MS,
    claimToken: "tok_guard",
  });
  assert.equal(claim.claimed, true);
  await finalizeVoiceCallDispatch({
    db,
    reminderId: "rem_alice_bad_evt",
    claimToken: "tok_guard",
    outcome: "called",
    callSid: "CA_GUARD",
    nowMs: BASE_MS + 1000,
    serverTimestamp: () => FieldValue.serverTimestamp(),
  });
  assert.equal((await aliceRemBadEvt.get()).data().voiceCallStatus, "called");
  assert.equal((await bobEvt.get()).data().reminderStatus, "whatsapp_sent");

  // Live Green API read skips call transactionally without invoking Twilio
  const readRem = await seedReminder("rem_live_read", {
    whatsappMessageId: "MSG_READ_1",
  });
  let calledOnRead = false;
  const resRead = await processVoiceFallbackReminder({
    db,
    reminderId: "rem_live_read",
    reminderSnapshotData: {
      userId: ALICE_UID,
      whatsappStatus: "sent",
      whatsappReadStatus: "delivered",
      whatsappMessageId: "MSG_READ_1",
      mobileNumber: "+919876543210",
      whatsappSentAt: OLD_SENT_DATE,
      voiceCallStatus: "pending",
      seenOnWebsite: false,
    },
    nowMs: () => BASE_MS,
    checkLiveStatus: async () => "read",
    getTwilioConfig: makeTwilioConfig,
    createTwilioCall: async () => {
      calledOnRead = true;
      return { sid: "CA_BAD" };
    },
    serverTimestamp: () => FieldValue.serverTimestamp(),
    logger: createLogger(),
  });
  assert.equal(calledOnRead, false);
  assert.equal(resRead.action, "skipped_live_read");
  assert.equal((await readRem.get()).data().voiceCallStatus, "skipped");

  // Deleted parent Event allows skipPendingVoiceCall, finalizeVoiceCallDispatch, and reconcileExpiredVoiceCallClaims cleanly
  const delEvtRem = await seedReminder("rem_del_evt_skip", { eventId: "evt_already_deleted" });
  const skipDel = await skipPendingVoiceCall({
    db,
    reminderId: "rem_del_evt_skip",
    expectedUserId: ALICE_UID,
    serverTimestamp: () => FieldValue.serverTimestamp(),
  });
  assert.equal(skipDel.skipped, true);
  assert.equal((await delEvtRem.get()).data().voiceCallStatus, "skipped");

  // Foreign parent Event is never mutated during skipPendingVoiceCall or reconcileExpiredVoiceCallClaims
  const bobEvt2 = await seedEvent("evt_bob_skip_guard", { userId: BOB_UID, reminderStatus: "whatsapp_sent" });
  const aliceRemBobEvt2 = await seedReminder("rem_alice_bob_skip", { userId: ALICE_UID, eventId: "evt_bob_skip_guard" });
  const skipForeign = await skipPendingVoiceCall({
    db,
    reminderId: "rem_alice_bob_skip",
    expectedUserId: ALICE_UID,
    serverTimestamp: () => FieldValue.serverTimestamp(),
  });
  assert.equal(skipForeign.skipped, true);
  assert.equal((await aliceRemBobEvt2.get()).data().voiceCallStatus, "skipped");
  assert.equal((await bobEvt2.get()).data().reminderStatus, "whatsapp_sent");

  const bobEvt3 = await seedEvent("evt_bob_rec_guard", { userId: BOB_UID, reminderStatus: "whatsapp_sent" });
  const aliceRemBobEvt3 = await seedReminder("rem_alice_bob_rec", { userId: ALICE_UID, eventId: "evt_bob_rec_guard" });
  await claimVoiceCallDispatch({
    db,
    reminderId: "rem_alice_bob_rec",
    expectedUserId: ALICE_UID,
    nowMs: BASE_MS,
    claimToken: "tok_rec_guard",
  });
  await reconcileExpiredVoiceCallClaims({
    db,
    nowMs: BASE_MS + CLAIM_LEASE_MS + 5000,
    serverTimestamp: () => FieldValue.serverTimestamp(),
    logger: createLogger(),
  });
  assert.equal((await aliceRemBobEvt3.get()).data().voiceCallStatus, "dispatch_unknown");
  assert.equal((await bobEvt3.get()).data().reminderStatus, "whatsapp_sent");
});
