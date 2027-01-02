// Server-only atomic voice-call claim, lease, dispatch, and reconciliation helpers (Stage A5.2.8.3).
//
// CONCURRENCY & AT-MOST-ONCE DESIGN:
// - Claim metadata (claimToken, timestamps, lease expiry, dispatch phase) lives exclusively
//   in server-only `voiceCallClaims/{reminderId}` (`firestore.rules: allow read, write: if false`).
// - Internal claim tokens and lease timestamps are NEVER written to user-readable
//   `reminders/{reminderId}` documents or returned to frontend / Agent API clients.
// - Firestore and Twilio do not share a transaction. To prevent duplicate calls on
//   crashes, network partitions, or expired leases, ANY ambiguous dispatch outcome or
//   expired `"calling"` lease transitions strictly to `"dispatch_unknown"` and is NEVER
//   automatically re-dispatched.

const crypto = require("node:crypto");
const { buildVoiceReminderTwiml } = require("./twiml");
const {
  maskPhoneForLog,
  redactSensitiveText,
  sanitizeTwilioError,
} = require("./redaction");

const REMINDERS_COLLECTION = "reminders";
const EVENTS_COLLECTION = "events";
const VOICE_CALL_CLAIMS_COLLECTION = "voiceCallClaims";
const SAFE_DOC_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

const CLAIM_LEASE_MS = 2 * 60 * 1000; // 2 minutes
const TWO_MINUTES_MS = 2 * 60 * 1000;
const ELIGIBLE_WHATSAPP_STATUSES = new Set(["sent", "failed"]);
const ACTIVE_CLAIM_STATES = new Set(["claimed", "dispatching"]);
const DEFINITIVE_REJECTION_HTTP_STATUSES = new Set([400, 401, 403, 404, 405, 422, 429]);

function getRefTimeMs(reminderData) {
  const sentAt = reminderData?.whatsappSentAt;
  if (sentAt && typeof sentAt.toDate === "function") return sentAt.toDate().getTime();
  if (sentAt instanceof Date) return sentAt.getTime();
  const createdAt = reminderData?.createdAt;
  if (createdAt && typeof createdAt.toDate === "function") return createdAt.toDate().getTime();
  if (createdAt instanceof Date) return createdAt.getTime();
  return 0;
}

function getSafeEventId(reminderData) {
  const raw = reminderData?.eventId;
  if (typeof raw !== "string" || !SAFE_DOC_ID_RE.test(raw)) return null;
  return raw;
}

function toMillis(ts) {
  if (ts && typeof ts.toMillis === "function") return ts.toMillis();
  if (ts instanceof Date) return ts.getTime();
  if (typeof ts === "number" && Number.isFinite(ts)) return ts;
  return null;
}

function isDefinitiveTwilioRejection(err) {
  const status = Number.isInteger(err?.status) ? err.status : null;
  return status !== null && DEFINITIVE_REJECTION_HTTP_STATUSES.has(status);
}

function classifyTwilioDispatchFailure(err, extraSecrets = []) {
  const sanitized = sanitizeTwilioError(err, extraSecrets);
  if (isDefinitiveTwilioRejection(err)) {
    return {
      outcome: "failed",
      code: sanitized.code,
      clientMessage: sanitized.clientMessage,
      logContext: sanitized.logContext,
    };
  }
  return {
    outcome: "dispatch_unknown",
    code: sanitized.code,
    clientMessage:
      "Voice call dispatch outcome could not be confirmed; manual check required.",
    logContext: sanitized.logContext,
  };
}

function generateClaimToken() {
  return crypto.randomBytes(24).toString("base64url");
}

async function skipPendingVoiceCall({
  db,
  reminderId,
  expectedUserId = null,
  serverTimestamp,
}) {
  if (typeof reminderId !== "string" || !SAFE_DOC_ID_RE.test(reminderId)) {
    return { skipped: false, reason: "invalid_reminder_id" };
  }

  const reminderRef = db.collection(REMINDERS_COLLECTION).doc(reminderId);
  const claimRef = db.collection(VOICE_CALL_CLAIMS_COLLECTION).doc(reminderId);

  return db.runTransaction(async (tx) => {
    const reminderSnap = await tx.get(reminderRef);
    const claimSnap = await tx.get(claimRef);
    if (!reminderSnap.exists) return { skipped: false, reason: "not_found" };

    const reminderData = reminderSnap.data() || {};
    if (
      typeof reminderData.userId !== "string" ||
      !reminderData.userId ||
      (expectedUserId && reminderData.userId !== expectedUserId)
    ) {
      return { skipped: false, reason: "owner_mismatch" };
    }

    if (reminderData.voiceCallStatus !== "pending" || claimSnap.exists) {
      return { skipped: false, reason: "not_pending" };
    }

    const eventId = getSafeEventId(reminderData);
    let eventRefToUpdate = null;
    if (eventId) {
      const eventRef = db.collection(EVENTS_COLLECTION).doc(eventId);
      const eventSnap = await tx.get(eventRef);
      if (eventSnap.exists && eventSnap.data()?.userId === reminderData.userId) {
        eventRefToUpdate = eventRef;
      }
    }

    tx.update(reminderRef, {
      voiceCallStatus: "skipped",
      whatsappReadStatus: "read",
      whatsappStatusUpdatedAt: serverTimestamp(),
    });
    if (eventRefToUpdate) {
      tx.update(eventRefToUpdate, { reminderStatus: "whatsapp_read" });
    }
    return { skipped: true, reason: "marked_skipped" };
  });
}

async function claimVoiceCallDispatch({
  db,
  reminderId,
  expectedUserId = null,
  nowMs = Date.now(),
  leaseMs = CLAIM_LEASE_MS,
  claimToken = generateClaimToken(),
  timestampFromMs = (ms) => new Date(ms),
}) {
  if (typeof reminderId !== "string" || !SAFE_DOC_ID_RE.test(reminderId)) {
    return { claimed: false, reason: "invalid_reminder_id" };
  }

  const reminderRef = db.collection(REMINDERS_COLLECTION).doc(reminderId);
  const claimRef = db.collection(VOICE_CALL_CLAIMS_COLLECTION).doc(reminderId);
  const cutoffMs = nowMs - TWO_MINUTES_MS;

  return db.runTransaction(async (tx) => {
    const reminderSnap = await tx.get(reminderRef);
    const claimSnap = await tx.get(claimRef);
    if (!reminderSnap.exists) return { claimed: false, reason: "not_found" };

    const reminderData = reminderSnap.data() || {};
    if (
      typeof reminderData.userId !== "string" ||
      !reminderData.userId ||
      (expectedUserId && reminderData.userId !== expectedUserId)
    ) {
      return { claimed: false, reason: "owner_mismatch" };
    }

    if (claimSnap.exists) {
      return { claimed: false, reason: "already_claimed" };
    }
    if (!ELIGIBLE_WHATSAPP_STATUSES.has(reminderData.whatsappStatus)) {
      return { claimed: false, reason: "whatsapp_not_eligible" };
    }
    if (reminderData.voiceCallStatus !== "pending") {
      return { claimed: false, reason: "status_not_pending" };
    }
    if (reminderData.seenOnWebsite === true) {
      return { claimed: false, reason: "seen_on_website" };
    }
    if (reminderData.whatsappReadStatus === "read") {
      return { claimed: false, reason: "whatsapp_already_read" };
    }
    if (getRefTimeMs(reminderData) > cutoffMs) {
      return { claimed: false, reason: "too_early" };
    }

    const eventId = getSafeEventId(reminderData);
    tx.update(reminderRef, { voiceCallStatus: "calling" });
    tx.set(claimRef, {
      reminderId,
      userId: reminderData.userId,
      eventId,
      claimToken,
      state: "claimed",
      claimedAt: timestampFromMs(nowMs),
      leaseExpiresAt: timestampFromMs(nowMs + leaseMs),
      dispatchStartedAt: null,
      finalizedAt: null,
      outcome: null,
      updatedAt: timestampFromMs(nowMs),
    });

    return {
      claimed: true,
      claimToken,
      reminderData: { ...reminderData },
    };
  });
}

async function markVoiceCallDispatching({
  db,
  reminderId,
  claimToken,
  nowMs = Date.now(),
  serverTimestamp = null,
  timestampFromMs = (ms) => new Date(ms),
}) {
  const reminderRef = db.collection(REMINDERS_COLLECTION).doc(reminderId);
  const claimRef = db.collection(VOICE_CALL_CLAIMS_COLLECTION).doc(reminderId);
  const resolveServerTs = () =>
    typeof serverTimestamp === "function" ? serverTimestamp() : timestampFromMs(nowMs);

  return db.runTransaction(async (tx) => {
    const reminderSnap = await tx.get(reminderRef);
    const claimSnap = await tx.get(claimRef);
    if (!reminderSnap.exists || !claimSnap.exists) {
      return { ok: false, cancelled: false, reason: "claim_or_reminder_missing" };
    }

    const reminderData = reminderSnap.data() || {};
    const claimData = claimSnap.data() || {};
    const leaseMs = toMillis(claimData.leaseExpiresAt);

    if (claimData.claimToken !== claimToken) {
      return { ok: false, cancelled: false, reason: "claim_token_mismatch" };
    }
    if (claimData.state === "skipped" || reminderData.voiceCallStatus === "skipped") {
      return { ok: false, cancelled: true, reason: "already_cancelled" };
    }
    if (claimData.state !== "claimed") {
      return { ok: false, cancelled: false, reason: "invalid_claim_state" };
    }
    if (claimData.dispatchStartedAt) {
      return { ok: false, cancelled: false, reason: "dispatch_already_started" };
    }
    if (reminderData.voiceCallStatus !== "calling") {
      return { ok: false, cancelled: false, reason: "reminder_status_changed" };
    }

    // Known pre-dispatch cancellation: finalize atomically to skipped and clear lease
    // rather than leaving the claim stranded until lease expiry marks dispatch_unknown.
    if (reminderData.seenOnWebsite === true || reminderData.whatsappReadStatus === "read") {
      const eventId = claimData.eventId || getSafeEventId(reminderData);
      let eventRefToUpdate = null;
      if (eventId) {
        const eventRef = db.collection(EVENTS_COLLECTION).doc(eventId);
        const eventSnap = await tx.get(eventRef);
        if (eventSnap.exists && eventSnap.data()?.userId === claimData.userId) {
          eventRefToUpdate = eventRef;
        }
      }

      tx.update(reminderRef, {
        voiceCallStatus: "skipped",
        whatsappReadStatus: "read",
        whatsappStatusUpdatedAt: resolveServerTs(),
      });
      tx.update(claimRef, {
        state: "skipped",
        outcome: "skipped",
        leaseExpiresAt: null,
        finalizedAt: timestampFromMs(nowMs),
        updatedAt: timestampFromMs(nowMs),
        reconciliationReason: "cancelled_before_dispatch",
      });
      if (eventRefToUpdate) {
        tx.update(eventRefToUpdate, { reminderStatus: "whatsapp_read" });
      }
      return { ok: false, cancelled: true, reason: "reminder_read_or_seen" };
    }

    if (leaseMs === null || leaseMs <= nowMs) {
      return { ok: false, cancelled: false, reason: "claim_lease_expired" };
    }

    tx.update(claimRef, {
      state: "dispatching",
      dispatchStartedAt: timestampFromMs(nowMs),
      updatedAt: timestampFromMs(nowMs),
    });
    return { ok: true, cancelled: false };
  });
}

// Persists late Twilio Call SID reconciliation metadata strictly on server-only
// voiceCallClaims/{reminderId} without altering claim state, outcome, or reminder doc.
async function recordLateTwilioCallSid({
  db,
  reminderId,
  claimToken,
  callSid,
  lateOutcome = "called",
  reason = "late_finalization",
  nowMs = Date.now(),
  timestampFromMs = (ms) => new Date(ms),
}) {
  if (typeof reminderId !== "string" || !SAFE_DOC_ID_RE.test(reminderId)) {
    return { recorded: false, reason: "invalid_reminder_id" };
  }
  if (typeof callSid !== "string" || !callSid.trim()) {
    return { recorded: false, reason: "missing_call_sid" };
  }
  const claimRef = db.collection(VOICE_CALL_CLAIMS_COLLECTION).doc(reminderId);

  return db.runTransaction(async (tx) => {
    const claimSnap = await tx.get(claimRef);
    if (!claimSnap.exists) {
      return { recorded: false, reason: "claim_missing" };
    }
    const claimData = claimSnap.data() || {};
    if (claimData.claimToken !== claimToken) {
      return { recorded: false, reason: "claim_token_mismatch" };
    }
    const existingSid =
      typeof claimData.reconciliationCallSid === "string" && claimData.reconciliationCallSid
        ? claimData.reconciliationCallSid
        : null;
    if (existingSid) {
      return { recorded: true, alreadyRecorded: true, reason: "already_recorded" };
    }

    tx.update(claimRef, {
      reconciliationCallSid: callSid.trim(),
      lateOutcome,
      reconciliationCallSidReason: reason,
      reconciliationRecordedAt: timestampFromMs(nowMs),
      updatedAt: timestampFromMs(nowMs),
    });
    return { recorded: true, alreadyRecorded: false, reason: null };
  });
}

async function finalizeVoiceCallDispatch({
  db,
  reminderId,
  claimToken,
  outcome,
  callSid = null,
  errorClientMessage = null,
  errorCode = null,
  nowMs = Date.now(),
  serverTimestamp,
  timestampFromMs = (ms) => new Date(ms),
}) {
  if (outcome !== "called" && outcome !== "failed" && outcome !== "dispatch_unknown") {
    throw new Error(`Invalid voice call dispatch outcome: ${outcome}`);
  }

  const reminderRef = db.collection(REMINDERS_COLLECTION).doc(reminderId);
  const claimRef = db.collection(VOICE_CALL_CLAIMS_COLLECTION).doc(reminderId);

  return db.runTransaction(async (tx) => {
    const reminderSnap = await tx.get(reminderRef);
    const claimSnap = await tx.get(claimRef);
    if (!reminderSnap.exists || !claimSnap.exists) {
      return { finalized: false, lostClaim: true, reason: "claim_or_reminder_missing" };
    }

    const reminderData = reminderSnap.data() || {};
    const claimData = claimSnap.data() || {};

    if (claimData.claimToken !== claimToken) {
      return { finalized: false, lostClaim: true, reason: "claim_token_mismatch" };
    }
    if (!ACTIVE_CLAIM_STATES.has(claimData.state)) {
      return { finalized: false, lostClaim: true, reason: "claim_already_finalized" };
    }
    if (reminderData.voiceCallStatus !== "calling") {
      return { finalized: false, lostClaim: true, reason: "reminder_status_changed" };
    }

    const eventId = claimData.eventId || getSafeEventId(reminderData);
    let eventRefToUpdate = null;
    if (eventId) {
      const eventRef = db.collection(EVENTS_COLLECTION).doc(eventId);
      const eventSnap = await tx.get(eventRef);
      if (eventSnap.exists && eventSnap.data()?.userId === claimData.userId) {
        eventRefToUpdate = eventRef;
      }
    }

    const reminderUpdate = {
      voiceCallStatus: outcome,
      voiceCallAttemptAt: serverTimestamp(),
    };
    let eventReminderStatus = null;

    if (outcome === "called") {
      reminderUpdate.voiceCallSid = callSid;
      eventReminderStatus = "call_triggered";
    } else if (outcome === "failed") {
      reminderUpdate.voiceCallError = errorClientMessage || "Voice call reminder failed.";
      reminderUpdate.voiceCallErrorCode = errorCode || "twilio_call_failed";
      eventReminderStatus = "call_failed";
    } else {
      reminderUpdate.voiceCallError =
        errorClientMessage ||
        "Voice call dispatch outcome could not be confirmed; manual check required.";
      reminderUpdate.voiceCallErrorCode = errorCode || "twilio_dispatch_unknown";
      eventReminderStatus = "call_dispatch_unknown";
    }

    tx.update(reminderRef, reminderUpdate);
    tx.update(claimRef, {
      state: outcome,
      outcome,
      leaseExpiresAt: null,
      finalizedAt: timestampFromMs(nowMs),
      updatedAt: timestampFromMs(nowMs),
    });
    if (eventRefToUpdate && eventReminderStatus) {
      tx.update(eventRefToUpdate, {
        reminderStatus: eventReminderStatus,
        ...(outcome === "called" ? { voiceCallAttemptAt: serverTimestamp() } : {}),
      });
    }

    return { finalized: true, lostClaim: false, outcome };
  });
}

async function reconcileExpiredVoiceCallClaims({
  db,
  nowMs = Date.now(),
  limit = 50,
  serverTimestamp = null,
  timestampFromMs = (ms) => new Date(ms),
  logger = null,
}) {
  const nowTs = timestampFromMs(nowMs);
  const resolveServerTs = () =>
    typeof serverTimestamp === "function" ? serverTimestamp() : nowTs;
  // Single-field query on leaseExpiresAt avoids requiring a new composite index.
  // Finalized claims clear leaseExpiresAt to null so only active claims appear here.
  const snap = await db
    .collection(VOICE_CALL_CLAIMS_COLLECTION)
    .where("leaseExpiresAt", "<=", nowTs)
    .limit(limit)
    .get();

  let reconciledCount = 0;

  for (const docSnap of snap.docs) {
    const reminderId = docSnap.id;
    const claimRef = db.collection(VOICE_CALL_CLAIMS_COLLECTION).doc(reminderId);
    const reminderRef = db.collection(REMINDERS_COLLECTION).doc(reminderId);

    const transitioned = await db.runTransaction(async (tx) => {
      const claimSnap = await tx.get(claimRef);
      const reminderSnap = await tx.get(reminderRef);
      if (!claimSnap.exists) return false;

      const claimData = claimSnap.data() || {};
      const leaseMs = toMillis(claimData.leaseExpiresAt);
      if (!ACTIVE_CLAIM_STATES.has(claimData.state)) return false;
      if (leaseMs === null || leaseMs > nowMs) return false;

      const reminderData = reminderSnap.exists ? reminderSnap.data() || {} : null;
      const eventId = claimData.eventId || (reminderData ? getSafeEventId(reminderData) : null);
      let eventRefToUpdate = null;
      if (eventId) {
        const eventRef = db.collection(EVENTS_COLLECTION).doc(eventId);
        const eventSnap = await tx.get(eventRef);
        if (eventSnap.exists && eventSnap.data()?.userId === claimData.userId) {
          eventRefToUpdate = eventRef;
        }
      }

      // Never assume an expired lease means Twilio did not place a call.
      tx.update(claimRef, {
        state: "dispatch_unknown",
        outcome: "dispatch_unknown",
        leaseExpiresAt: null,
        finalizedAt: timestampFromMs(nowMs),
        updatedAt: timestampFromMs(nowMs),
        reconciliationReason: "lease_expired",
      });

      if (reminderSnap.exists && reminderData.voiceCallStatus === "calling") {
        tx.update(reminderRef, {
          voiceCallStatus: "dispatch_unknown",
          voiceCallAttemptAt: resolveServerTs(),
          voiceCallError:
            "Voice call claim expired before completion; manual check required.",
          voiceCallErrorCode: "claim_lease_expired",
        });
        if (eventRefToUpdate) {
          tx.update(eventRefToUpdate, { reminderStatus: "call_dispatch_unknown" });
        }
      }

      return true;
    });

    if (transitioned) {
      reconciledCount++;
      logger?.warn?.("Expired voice-call claim marked dispatch_unknown", {
        event: "voice_call_claim_expired_reconciled",
        reminderId,
      });
    }
  }

  return { reconciledCount };
}

async function processVoiceFallbackReminder({
  db,
  reminderId,
  reminderSnapshotData,
  nowMs = () => Date.now(),
  leaseMs = CLAIM_LEASE_MS,
  checkLiveStatus = null,
  getTwilioConfig,
  createTwilioCall,
  serverTimestamp,
  timestampFromMs = (ms) => new Date(ms),
  logger,
  claimTokenFactory = generateClaimToken,
}) {
  const currentMs = nowMs();
  if (getRefTimeMs(reminderSnapshotData) > currentMs - TWO_MINUTES_MS) {
    return { action: "too_early" };
  }

  if (
    reminderSnapshotData?.whatsappReadStatus === "read" ||
    reminderSnapshotData?.seenOnWebsite === true ||
    reminderSnapshotData?.voiceCallStatus === "skipped"
  ) {
    const res = await skipPendingVoiceCall({
      db,
      reminderId,
      expectedUserId: reminderSnapshotData?.userId || null,
      serverTimestamp,
    });
    if (res.skipped) {
      logger?.info?.(`WhatsApp read or seen on website → skipping call for reminder ${reminderId}`);
    }
    return { action: res.skipped ? "skipped" : "not_eligible", reason: res.reason };
  }

  // Perform external Green API status check strictly outside any Firestore transaction.
  if (checkLiveStatus && reminderSnapshotData?.whatsappMessageId && reminderSnapshotData?.mobileNumber) {
    const liveStatus = await checkLiveStatus(reminderId, reminderSnapshotData);
    if (liveStatus === "read") {
      const res = await skipPendingVoiceCall({
        db,
        reminderId,
        expectedUserId: reminderSnapshotData?.userId || null,
        serverTimestamp,
      });
      if (res.skipped) {
        logger?.info?.(`Live status is READ → skipping voice call for reminder ${reminderId}`);
      }
      return { action: res.skipped ? "skipped_live_read" : "not_eligible", reason: res.reason };
    }
  }

  // Validate Twilio config before claiming so missing env vars never strand reminders.
  const twilioConfig = getTwilioConfig();
  if (!twilioConfig?.accountSid || !twilioConfig?.authToken || !twilioConfig?.twilioPhone) {
    logger?.warn?.("Twilio credentials not configured");
    return { action: "twilio_not_configured" };
  }

  const claim = await claimVoiceCallDispatch({
    db,
    reminderId,
    expectedUserId: reminderSnapshotData?.userId || null,
    nowMs: nowMs(),
    leaseMs,
    claimToken: claimTokenFactory(),
    timestampFromMs,
  });

  if (!claim.claimed) {
    return { action: "claim_denied", reason: claim.reason };
  }

  const freshData = claim.reminderData;
  let phone = String(freshData.mobileNumber || "").replace(/[^\d]/g, "");
  if (phone.length === 10) phone = "91" + phone;
  const toPhone = "+" + phone;

  const twiml = buildVoiceReminderTwiml({
    personName: freshData.personName,
    eventTitle: freshData.eventTitle,
    eventTime: freshData.eventTime,
    eventDescription: freshData.eventDescription,
    eventNotes: freshData.eventNotes,
    scheduleNoun: "schedule",
  });

  const markResult = await markVoiceCallDispatching({
    db,
    reminderId,
    claimToken: claim.claimToken,
    nowMs: nowMs(),
    serverTimestamp,
    timestampFromMs,
  });
  if (!markResult.ok) {
    logger?.warn?.(
      markResult.cancelled
        ? "Cancelled Twilio call before dispatch; claim finalized as skipped"
        : "Aborted Twilio call before dispatch; claim no longer valid",
      {
        event: markResult.cancelled
          ? "voice_call_cancelled_before_dispatch"
          : "voice_call_dispatch_aborted",
        reminderId,
        reason: markResult.reason,
      }
    );
    return {
      action: markResult.cancelled ? "skipped_before_dispatch" : "dispatch_aborted",
      reason: markResult.reason,
    };
  }

  let call;
  try {
    call = await createTwilioCall({
      accountSid: twilioConfig.accountSid,
      authToken: twilioConfig.authToken,
      from: twilioConfig.twilioPhone,
      to: toPhone,
      twiml,
    });
  } catch (callError) {
    const failure = classifyTwilioDispatchFailure(callError, [
      twilioConfig.accountSid,
      twilioConfig.authToken,
    ]);
    logger?.error?.("Voice call failed or outcome unknown", {
      event: failure.outcome === "failed" ? "twilio_call_failed" : "twilio_dispatch_unknown",
      reminderId,
      outcome: failure.outcome,
      ...failure.logContext,
    });

    try {
      const fin = await finalizeVoiceCallDispatch({
        db,
        reminderId,
        claimToken: claim.claimToken,
        outcome: failure.outcome,
        errorClientMessage: failure.clientMessage,
        errorCode: failure.code,
        nowMs: nowMs(),
        serverTimestamp,
        timestampFromMs,
      });
      if (fin.lostClaim) {
        logger?.warn?.("Voice call failure finalization skipped; claim lost", {
          event: "twilio_finalization_claim_lost",
          reminderId,
          outcome: failure.outcome,
          reason: fin.reason,
        });
      }
      return { action: fin.finalized ? failure.outcome : "claim_lost", reason: fin.reason };
    } catch (finalizeError) {
      logger?.error?.("Failed to finalize voice call failure; leaving claim for reconciliation", {
        event: "twilio_finalization_failed",
        reminderId,
        outcome: failure.outcome,
        detail: redactSensitiveText(finalizeError?.message, [
          twilioConfig.accountSid,
          twilioConfig.authToken,
        ]),
      });
      return { action: "finalization_failed", outcome: failure.outcome };
    }
  }

  logger?.info?.("Voice call initiated", {
    event: "twilio_call_initiated",
    reminderId,
    recipient: maskPhoneForLog(toPhone),
    callSid: call?.sid || null,
  });

  const persistLateSid = async (reason) => {
    if (!call?.sid) return;
    try {
      const rec = await recordLateTwilioCallSid({
        db,
        reminderId,
        claimToken: claim.claimToken,
        callSid: call.sid,
        lateOutcome: "called",
        reason,
        nowMs: nowMs(),
        timestampFromMs,
      });
      if (!rec.recorded) {
        logger?.warn?.("Could not persist late Twilio Call SID reconciliation record", {
          event: "twilio_reconciliation_not_recorded",
          reminderId,
          callSid: call.sid,
          reason: rec.reason,
        });
      }
    } catch (reconcileError) {
      logger?.error?.("Failed to persist late Twilio Call SID reconciliation metadata", {
        event: "twilio_reconciliation_persist_failed",
        reminderId,
        callSid: call.sid,
        detail: redactSensitiveText(reconcileError?.message, [
          twilioConfig.accountSid,
          twilioConfig.authToken,
        ]),
      });
    }
  };

  try {
    const fin = await finalizeVoiceCallDispatch({
      db,
      reminderId,
      claimToken: claim.claimToken,
      outcome: "called",
      callSid: call?.sid || null,
      nowMs: nowMs(),
      serverTimestamp,
      timestampFromMs,
    });
    if (fin.lostClaim) {
      logger?.warn?.("Voice call succeeded but finalization lost claim; manual reconciliation required", {
        event: "twilio_finalization_claim_lost",
        reminderId,
        outcome: "called",
        callSid: call?.sid || null,
        reason: fin.reason,
      });
      await persistLateSid(fin.reason || "lost_claim");
    }
    return {
      action: fin.finalized ? "called" : "claim_lost",
      callSid: call?.sid || null,
      reason: fin.reason,
    };
  } catch (finalizeError) {
    logger?.error?.("Voice call succeeded but Firestore finalization failed; manual reconciliation required", {
      event: "twilio_finalization_failed",
      reminderId,
      outcome: "called",
      callSid: call?.sid || null,
      detail: redactSensitiveText(finalizeError?.message, [
        twilioConfig.accountSid,
        twilioConfig.authToken,
      ]),
    });
    await persistLateSid("finalization_failed");
    return { action: "finalization_failed", outcome: "called", callSid: call?.sid || null };
  }
}

module.exports = {
  REMINDERS_COLLECTION,
  EVENTS_COLLECTION,
  VOICE_CALL_CLAIMS_COLLECTION,
  CLAIM_LEASE_MS,
  TWO_MINUTES_MS,
  ACTIVE_CLAIM_STATES,
  isDefinitiveTwilioRejection,
  classifyTwilioDispatchFailure,
  skipPendingVoiceCall,
  claimVoiceCallDispatch,
  markVoiceCallDispatching,
  recordLateTwilioCallSid,
  finalizeVoiceCallDispatch,
  reconcileExpiredVoiceCallClaims,
  processVoiceFallbackReminder,
};
