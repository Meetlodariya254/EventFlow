// Authenticated Cloud Functions v2 callable handler for reminder acknowledgement
// and pending Twilio voice-call cancellation (Stage A5.2.8.1).
//
// SECURITY & STATE MODEL:
// - UID is derived strictly from `request.auth.uid` (never from request payload).
// - Caller-supplied `userId` / `uid` spoofing is rejected; only `reminderId` is accepted.
// - Ownership of both `reminders/{reminderId}` and any referenced `events/{eventId}` is
//   verified inside a single Firestore transaction before any write occurs.
// - Missing or foreign-owned reminders/events return uniform non-disclosing `not-found`.
// - Only `voiceCallStatus === "pending"` (with no claim doc) OR an unstarted claim
//   (`voiceCallStatus === "calling"`, `voiceCallClaims/{id}.state === "claimed"`,
//   `dispatchStartedAt` absent/null, matching owner & non-empty claimToken) transitions
//   atomically to `"skipped"` (clearing `leaseExpiresAt: null` on the claim doc and
//   setting linked owned `events/{eventId}.reminderStatus: "whatsapp_read"`).
// - Once dispatch has started (`state === "dispatching"` or `dispatchStartedAt` set),
//   or in `"dispatch_unknown"` / `"called"` / `"failed"`, acknowledgement preserves all
//   dispatch/call status fields and linked Event status, only marking `seenOnWebsite: true`,
//   and returns `cancelled: false, status: "already_dispatched"`.

const { isSafeUid } = require("./credentials");
const { redactSensitiveText } = require("./redaction");

const REMINDERS_COLLECTION = "reminders";
const EVENTS_COLLECTION = "events";
const VOICE_CALL_CLAIMS_COLLECTION = "voiceCallClaims";
const SAFE_DOC_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const ALLOWED_REQUEST_KEYS = new Set(["reminderId"]);
const NON_CANCELLABLE_VOICE_STATUSES = new Set([
  "calling",
  "dispatch_unknown",
  "called",
  "failed",
]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function requireValidAcknowledgeRequest(request, HttpsErrorImpl) {
  const uid = typeof request?.auth?.uid === "string" ? request.auth.uid.trim() : "";
  if (!uid || !isSafeUid(uid)) {
    throw new HttpsErrorImpl("unauthenticated", "Authentication is required.");
  }

  const data = request?.data;
  if (!isPlainObject(data)) {
    throw new HttpsErrorImpl("invalid-argument", "Invalid request payload.");
  }

  for (const key of ["userId", "uid"]) {
    if (data[key] !== undefined && data[key] !== null) {
      if (typeof data[key] !== "string" || data[key].trim() !== uid) {
        throw new HttpsErrorImpl(
          "permission-denied",
          "Cannot access another user's reminder."
        );
      }
      throw new HttpsErrorImpl("invalid-argument", "Unexpected request field.");
    }
  }

  for (const key of Object.keys(data)) {
    if (!ALLOWED_REQUEST_KEYS.has(key)) {
      throw new HttpsErrorImpl("invalid-argument", "Unexpected request field.");
    }
  }

  const reminderId = data.reminderId;
  if (typeof reminderId !== "string" || !SAFE_DOC_ID_RE.test(reminderId)) {
    throw new HttpsErrorImpl("invalid-argument", "A valid reminderId is required.");
  }

  return { uid, reminderId };
}

function createAcknowledgeReminderHandler({
  db,
  serverTimestamp,
  logger,
  HttpsErrorImpl,
}) {
  return async function acknowledgeReminderHandler(request) {
    const { uid, reminderId } = requireValidAcknowledgeRequest(request, HttpsErrorImpl);
    const reminderRef = db.collection(REMINDERS_COLLECTION).doc(reminderId);
    const claimRef = db.collection(VOICE_CALL_CLAIMS_COLLECTION).doc(reminderId);

    try {
      const outcome = await db.runTransaction(async (tx) => {
        const reminderSnap = await tx.get(reminderRef);
        const claimSnap = await tx.get(claimRef);
        if (!reminderSnap.exists) {
          throw new HttpsErrorImpl("not-found", "Reminder not found.");
        }

        const reminderData = reminderSnap.data() || {};
        if (typeof reminderData.userId !== "string" || reminderData.userId !== uid) {
          // Uniform non-disclosing error avoids revealing foreign reminder IDs.
          throw new HttpsErrorImpl("not-found", "Reminder not found.");
        }

        const hasEventId =
          reminderData.eventId !== undefined &&
          reminderData.eventId !== null &&
          reminderData.eventId !== "";

        let eventRefToUpdate = null;
        if (hasEventId) {
          if (
            typeof reminderData.eventId !== "string" ||
            !SAFE_DOC_ID_RE.test(reminderData.eventId)
          ) {
            throw new HttpsErrorImpl(
              "failed-precondition",
              "Reminder event reference is invalid."
            );
          }
          const eventRef = db.collection(EVENTS_COLLECTION).doc(reminderData.eventId);
          const eventSnap = await tx.get(eventRef);
          if (eventSnap.exists) {
            if (eventSnap.data()?.userId !== uid) {
              // Abort before any write if parent Event belongs to another user.
              throw new HttpsErrorImpl("not-found", "Reminder not found.");
            }
            eventRefToUpdate = eventRef;
          }
          // If the parent Event was deleted, still allow the owner to cancel their pending call.
        }

        const currentVoiceStatus =
          typeof reminderData.voiceCallStatus === "string"
            ? reminderData.voiceCallStatus.trim()
            : "";
        const alreadySeen = reminderData.seenOnWebsite === true;

        if (currentVoiceStatus === "pending") {
          // Defense in depth: never report cancelled if a server claim record already exists.
          if (claimSnap.exists) {
            if (!alreadySeen) {
              tx.update(reminderRef, { seenOnWebsite: true });
            }
            return {
              acknowledged: true,
              cancelled: false,
              alreadyAcknowledged: alreadySeen,
              status: "already_dispatched",
              voiceCallStatus: "calling",
            };
          }

          tx.update(reminderRef, {
            whatsappReadStatus: "read",
            voiceCallStatus: "skipped",
            seenOnWebsite: true,
            whatsappStatusUpdatedAt: serverTimestamp(),
          });
          if (eventRefToUpdate) {
            tx.update(eventRefToUpdate, {
              reminderStatus: "whatsapp_read",
            });
          }
          return {
            acknowledged: true,
            cancelled: true,
            alreadyAcknowledged: false,
            status: "cancelled",
            voiceCallStatus: "skipped",
          };
        }

        if (currentVoiceStatus === "skipped") {
          if (!alreadySeen) {
            tx.update(reminderRef, { seenOnWebsite: true });
          }
          return {
            acknowledged: true,
            cancelled: false,
            alreadyAcknowledged: true,
            status: "already_acknowledged",
            voiceCallStatus: "skipped",
          };
        }

        if (NON_CANCELLABLE_VOICE_STATUSES.has(currentVoiceStatus)) {
          // Case A (M1): Claim exists, owned by caller, and Twilio dispatch has NOT started.
          if (currentVoiceStatus === "calling" && claimSnap.exists) {
            const claimData = claimSnap.data() || {};
            const canCancelClaimed =
              claimData.state === "claimed" &&
              !claimData.dispatchStartedAt &&
              typeof claimData.claimToken === "string" &&
              claimData.claimToken.length > 0 &&
              claimData.userId === uid;

            if (canCancelClaimed) {
              const ts = serverTimestamp();
              tx.update(reminderRef, {
                whatsappReadStatus: "read",
                voiceCallStatus: "skipped",
                seenOnWebsite: true,
                whatsappStatusUpdatedAt: ts,
              });
              tx.update(claimRef, {
                state: "skipped",
                outcome: "skipped",
                leaseExpiresAt: null,
                finalizedAt: ts,
                updatedAt: ts,
                reconciliationReason: "acknowledged_before_dispatch",
              });
              if (eventRefToUpdate) {
                tx.update(eventRefToUpdate, {
                  reminderStatus: "whatsapp_read",
                });
              }
              return {
                acknowledged: true,
                cancelled: true,
                alreadyAcknowledged: false,
                status: "cancelled",
                voiceCallStatus: "skipped",
              };
            }
          }

          // Case B: Dispatch already started, ambiguous, or terminal — preserve state intact.
          if (!alreadySeen) {
            tx.update(reminderRef, { seenOnWebsite: true });
          }
          return {
            acknowledged: true,
            cancelled: false,
            alreadyAcknowledged: alreadySeen,
            status: "already_dispatched",
            voiceCallStatus: currentVoiceStatus,
          };
        }

        throw new HttpsErrorImpl(
          "failed-precondition",
          "Reminder cannot be acknowledged in its current state."
        );
      });

      logger.info("Reminder acknowledgement processed", {
        event: "reminder_acknowledged",
        reminderId,
        uid,
        status: outcome.status,
        voiceCallStatus: outcome.voiceCallStatus,
        alreadyAcknowledged: outcome.alreadyAcknowledged,
      });

      return outcome;
    } catch (err) {
      if (err instanceof HttpsErrorImpl) throw err;
      logger.error("Failed to acknowledge reminder", {
        event: "reminder_acknowledge_failed",
        reminderId,
        uid,
        detail: redactSensitiveText(err?.message),
      });
      throw new HttpsErrorImpl("internal", "Failed to acknowledge reminder.");
    }
  };
}

module.exports = {
  REMINDERS_COLLECTION,
  EVENTS_COLLECTION,
  VOICE_CALL_CLAIMS_COLLECTION,
  SAFE_DOC_ID_RE,
  NON_CANCELLABLE_VOICE_STATUSES,
  requireValidAcknowledgeRequest,
  createAcknowledgeReminderHandler,
};
