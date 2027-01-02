const { onSchedule } = require("firebase-functions/v2/scheduler");
const { onDocumentCreated } = require("firebase-functions/v2/firestore");
const { onRequest, onCall, HttpsError } = require("firebase-functions/v2/https");
const { logger } = require("firebase-functions");
const { initializeApp, getApps, getApp } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const { getAuth } = require("firebase-admin/auth");
const { createAgentApiHandler } = require("./agentApi");
const { buildVoiceReminderTwiml } = require("./twiml");
const {
  buildSentReminderUpdate,
  resolveStatusCheckCredentials,
  createGreenApiWebhookHandler,
} = require("./greenApiWebhookSecurity");
const {
  USER_SECRETS_COLLECTION,
  resolveGreenApiCredentials,
  createCredentialError,
} = require("./credentials");
const {
  redactSensitiveText,
  maskPhoneForLog,
  sanitizeGreenApiError,
  sanitizeTwilioError,
} = require("./redaction");
const {
  createSetWhatsAppConfigHandler,
  createGetWhatsAppConfigStatusHandler,
  createClearWhatsAppConfigHandler,
} = require("./whatsappConfig");

const app = getApps().length ? getApp() : initializeApp();
const db = getFirestore(app);
const adminAuth = getAuth(app);

async function getUserSecretDoc(uid) {
  const snap = await db.collection(USER_SECRETS_COLLECTION).doc(uid).get();
  return snap.exists ? snap.data() : null;
}

async function getLegacyUserDoc(uid) {
  const snap = await db.collection("users").doc(uid).get();
  return snap.exists ? snap.data() : null;
}

// ============================================================
// HELPER: Send WhatsApp via Green API (free, personal number)
// Messages come from YOUR OWN WhatsApp number after QR scan.
// Free plan: 100 messages/month. No Meta account needed.
// ============================================================
async function sendGreenApiWhatsApp({ mobileNumber, message, userId }) {
  const creds = await resolveGreenApiCredentials({
    userId,
    env: process.env,
    getUserSecret: getUserSecretDoc,
    getUserDoc: getLegacyUserDoc,
  });

  if (!creds.ok) {
    throw createCredentialError(
      creds.reason,
      "Green API credentials not configured or invalid."
    );
  }

  if (creds.legacyPlaintextSource) {
    logger.warn("Using legacy plaintext Green API credentials from users/{uid}", {
      event: "legacy_plaintext_user_credentials",
      userId,
    });
  }

  const { instanceId, apiToken, dispatchMode } = creds;

  // chatId format: countryCode+number@c.us  (no + or spaces)
  let phone = mobileNumber.replace(/[^\d]/g, "");
  if (phone.length === 10) phone = "91" + phone; // default India
  const chatId = `${phone}@c.us`;

  const url = `https://api.green-api.com/waInstance${instanceId}/sendMessage/${apiToken}`;

  let response;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chatId, message }),
      });
      break;
    } catch (err) {
      if (attempt === 3) {
        const sanitized = sanitizeGreenApiError({ err, extraSecrets: [apiToken] });
        const safeErr = new Error(sanitized.clientMessage);
        safeErr.code = sanitized.code;
        safeErr.logContext = sanitized.logContext;
        throw safeErr;
      }
      logger.warn("Green API fetch attempt failed; retrying", {
        event: "green_api_fetch_retry",
        attempt,
        detail: redactSensitiveText(err?.message, [apiToken]),
      });
      await new Promise((r) => setTimeout(r, 1500));
    }
  }

  let result = null;
  try {
    result = await response.json();
  } catch (parseErr) {
    const sanitized = sanitizeGreenApiError({
      err: parseErr,
      status: response.status,
      extraSecrets: [apiToken],
    });
    const safeErr = new Error(sanitized.clientMessage);
    safeErr.code = sanitized.code;
    safeErr.logContext = sanitized.logContext;
    throw safeErr;
  }

  if (!response.ok || result?.error) {
    const sanitized = sanitizeGreenApiError({
      status: response.status,
      result,
      extraSecrets: [apiToken],
    });
    const safeErr = new Error(sanitized.clientMessage);
    safeErr.code = sanitized.code;
    safeErr.logContext = sanitized.logContext;
    throw safeErr;
  }

  const messageId = result.idMessage;
  logger.info("Green API WhatsApp sent", {
    event: "green_api_sent",
    recipient: maskPhoneForLog(chatId),
    messageId,
    dispatchMode,
  });
  return {
    messageId,
    instanceId,
    dispatchMode,
  };
}

// ============================================================
// FUNCTION 1: checkAndSendReminders
// Runs every minute server-side (Cloud Scheduler).
// Finds events due in ≤2 min and creates reminder docs.
// Works 24/7 even when the browser is completely closed.
// ============================================================
exports.checkAndSendReminders = onSchedule(
  {
    schedule: "every 1 minutes",
    timeZone: "Asia/Kolkata",
    region: "asia-south1",
  },
  async () => {
    try {
      const now = new Date();
      // Look 2 minutes ahead — reminder fires exactly 2 minutes before event start
      const twoMinutesFromNow = new Date(now.getTime() + 2 * 60 * 1000);
      // 10-minute catch-up window handles any server timing jitter
      const tenMinutesAgo = new Date(now.getTime() - 10 * 60 * 1000);

      const eventsSnapshot = await db.collection("events").get();
      let reminderCount = 0;
      let skippedCount = 0;

      for (const eventDoc of eventsSnapshot.docs) {
        const eventData = eventDoc.data();

        // Skip events without required fields
        if (!eventData.userId || !eventData.mobileNumber || !eventData.startTime) {
          logger.warn(`Event ${eventDoc.id} missing required fields (userId/mobileNumber/startTime) — skipping`);
          skippedCount++;
          continue;
        }

        let eventDateTime;
        if (eventData.eventDateTimeUTC?.toDate) {
          eventDateTime = eventData.eventDateTimeUTC.toDate();
        } else if (eventData.eventDateTimeUTC) {
          eventDateTime = new Date(eventData.eventDateTimeUTC);
        } else {
          // Fallback for older events: compute exact UTC epoch assuming event date & time are in IST (+05:30)
          const dateObj = eventData.date?.toDate ? eventData.date.toDate() : new Date(eventData.date);
          const formatter = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" });
          const dateStr = formatter.format(dateObj); // YYYY-MM-DD in IST
          eventDateTime = new Date(`${dateStr}T${eventData.startTime || "00:00"}:00+05:30`);
        }

        // Fire when event is within 2 minutes of starting (or up to 10 min past)
        const isUpcoming = eventDateTime <= twoMinutesFromNow;
        const notTooOld  = eventDateTime >= tenMinutesAgo;

        if (isUpcoming && notTooOld) {
          const existing = await db
            .collection("reminders")
            .where("eventId", "==", eventDoc.id)
            .limit(1)
            .get();

          if (existing.empty) {
            await db.collection("reminders").add({
              eventId:          eventDoc.id,
              userId:           eventData.userId,
              mobileNumber:     eventData.mobileNumber,
              personName:       eventData.personName,
              eventTitle:       eventData.title,
              eventDescription: eventData.description || "",
              eventNotes:       eventData.notes || "",
              eventTime:        eventData.startTime,
              eventDate:        eventData.date,
              whatsappStatus:   "pending",
              whatsappMessageId: null,
              whatsappReadStatus: "unknown",
              voiceCallStatus:  "pending",
              createdAt: FieldValue.serverTimestamp(),
            });

            reminderCount++;
            logger.info(`Created reminder for event: "${eventData.title}" (${eventDoc.id}) at ${eventDateTime.toISOString()}`);
          }
        }
      }

      logger.info(
        `Checked ${eventsSnapshot.size} events → ${reminderCount} reminders created, ${skippedCount} skipped (missing fields)`
      );
    } catch (error) {
      logger.error("Error in checkAndSendReminders:", error);
      throw error;
    }
  }
);

// ============================================================
// FUNCTION 2: sendWhatsAppReminder
// Fires automatically when a reminder doc is created.
// Sends WhatsApp via Green API (personal number, free).
// ============================================================
exports.sendWhatsAppReminder = onDocumentCreated(
  {
    document: "reminders/{reminderId}",
    region: "asia-south1",
  },
  async (event) => {
    const snapshot = event.data;
    if (!snapshot) return;

    const reminderData = snapshot.data();
    const reminderId   = event.params.reminderId;

    try {
      // Format date for the message (e.g. "4 Jul 2026")
      let dateStr = "today";
      if (reminderData.eventDate) {
        const d = reminderData.eventDate?.toDate
          ? reminderData.eventDate.toDate()
          : new Date(reminderData.eventDate);
        dateStr = d.toLocaleDateString("en-IN", {
          day: "numeric", month: "short", year: "numeric",
          timeZone: "Asia/Kolkata",
        });
      }

      // Format time to 12-hour format
      let timeStr = reminderData.eventTime || "";
      if (timeStr) {
        const [h, m] = timeStr.split(":").map(Number);
        const period = h >= 12 ? "PM" : "AM";
        timeStr = `${h % 12 || 12}:${String(m).padStart(2, "0")} ${period}`;
      }

      const descText = reminderData.eventDescription
        ? `\n📝 *Description:* ${reminderData.eventDescription}`
        : "";

      const notesText = reminderData.eventNotes
        ? `\n💡 *Notes:* ${reminderData.eventNotes}`
        : "";

      const message =
        `🔔 *Reminder from EventFlow*\n\n` +
        `Hi ${reminderData.personName}! This is a reminder for your upcoming event:\n\n` +
        `📌 *${reminderData.eventTitle}*\n` +
        `📅 ${dateStr} at ${timeStr}` +
        `${descText}` +
        `${notesText}\n\n` +
        `Don't miss it! ⏰`;

      const { messageId, instanceId, dispatchMode } = await sendGreenApiWhatsApp({
        mobileNumber: reminderData.mobileNumber,
        message,
        userId: reminderData.userId,
      });

      await snapshot.ref.update(
        buildSentReminderUpdate({
          messageId,
          instanceId,
          dispatchMode,
          sentAt: FieldValue.serverTimestamp(),
        })
      );

      if (reminderData.eventId) {
        await db.collection("events").doc(reminderData.eventId).update({
          reminderStatus: "whatsapp_sent",
          whatsappSentAt: FieldValue.serverTimestamp(),
        }).catch(() => {});
      }

      logger.info(`WhatsApp sent for reminder ${reminderId}, messageId: ${messageId}`);
    } catch (error) {
      const safeError = error?.logContext
        ? { code: error.code, clientMessage: error.message, logContext: error.logContext }
        : sanitizeGreenApiError({ err: error });
      logger.error("Error sending WhatsApp reminder", {
        event: "green_api_send_failed",
        reminderId,
        ...safeError.logContext,
      });
      await snapshot.ref.update({
        whatsappStatus: "failed",
        whatsappError: safeError.clientMessage,
        whatsappErrorCode: safeError.code,
      });
      if (reminderData.eventId) {
        await db.collection("events").doc(reminderData.eventId).update({
          reminderStatus: "whatsapp_failed",
        }).catch(() => {});
      }
    }
  }
);

// ============================================================
// FUNCTION 3: greenApiWebhook
// Green API calls this URL when a message is delivered/read.
// Configure in: green-api.com → Instance → Settings → Webhooks
//   URL: https://greenapiwebhook-wwyda5agqq-el.a.run.app
//   Token (webhookUrlToken): value of GREEN_API_WEBHOOK_SECRET (sent as Authorization: Bearer)
//   Enable: "Notifications of outgoing messages statuses" ✅
//
// When status = "read" → voiceCallStatus set to "skipped"
// → The voice call scheduler will NOT call the user.
// Auth mode defaults to "enforce" (fail closed). Opt-in "warn" mode exists only
// for controlled rollout monitoring via GREEN_API_WEBHOOK_AUTH_MODE=warn.
// ============================================================
exports.greenApiWebhook = onRequest(
  { region: "asia-south1" },
  createGreenApiWebhookHandler({
    db,
    serverTimestamp: () => FieldValue.serverTimestamp(),
    logger,
    getConfig: () => ({
      webhookSecret: process.env.GREEN_API_WEBHOOK_SECRET,
      authMode: process.env.GREEN_API_WEBHOOK_AUTH_MODE,
      globalInstanceId: process.env.GREEN_API_INSTANCE_ID,
    }),
  })
);

async function checkGreenApiMessageStatus({ instanceId, apiToken, chatId, messageId }) {
  if (!instanceId || !apiToken || !chatId || !messageId) return null;
  try {
    const url = `https://api.green-api.com/waInstance${instanceId}/getMessage/${apiToken}`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chatId, idMessage: messageId }),
    });
    if (!res.ok) {
      const sanitized = sanitizeGreenApiError({ status: res.status, extraSecrets: [apiToken] });
      logger.warn("Green API getMessage returned non-OK status", {
        event: "green_api_status_http_error",
        messageId,
        ...sanitized.logContext,
      });
      return null;
    }
    const data = await res.json();
    return (data?.statusMessage || data?.status || data?.statusData?.status || "").toLowerCase();
  } catch (err) {
    logger.warn("Failed to check Green API status", {
      event: "green_api_status_fetch_error",
      messageId,
      detail: redactSensitiveText(err?.message, [apiToken]),
    });
    return null;
  }
}

// ============================================================
// FUNCTION 4: checkAndSendVoiceCalls
// Runs every minute. If WhatsApp sent 2+ min ago and NOT read
// → Twilio voice call (fallback reminder). If read → skip.
// ============================================================
exports.checkAndSendVoiceCalls = onSchedule(
  {
    schedule: "every 1 minutes",
    timeZone: "Asia/Kolkata",
    region: "asia-south1",
  },
  async () => {
    try {
      const now           = new Date();
      const twoMinutesAgo = new Date(now.getTime() - 2 * 60 * 1000);

      const remindersSnapshot = await db
        .collection("reminders")
        .where("whatsappStatus",   "in", ["sent", "failed"])
        .where("voiceCallStatus",  "==", "pending")
        .get();

      for (const reminderDoc of remindersSnapshot.docs) {
        const reminderData  = reminderDoc.data();
        const refTime = reminderData.whatsappSentAt?.toDate?.() || reminderData.createdAt?.toDate?.() || new Date(0);

        // Wait 2 minutes after WhatsApp attempt or creation
        if (refTime > twoMinutesAgo) continue;

        // User already read the WhatsApp or saw on website — skip call ✅
        if (reminderData.whatsappReadStatus === "read" || reminderData.seenOnWebsite || reminderData.voiceCallStatus === "skipped") {
          await reminderDoc.ref.update({ voiceCallStatus: "skipped", whatsappReadStatus: "read" });
          if (reminderData.eventId) {
            await db.collection("events").doc(reminderData.eventId).update({
              reminderStatus: "whatsapp_read",
            }).catch(() => {});
          }
          logger.info(`WhatsApp read or seen on website → skipping call for reminder ${reminderDoc.id}`);
          continue;
        }

        // Live check directly via Green API getMessage using the originally recorded dispatch identity
        if (reminderData.whatsappMessageId && reminderData.mobileNumber) {
          const credResolution = await resolveStatusCheckCredentials({
            reminderData,
            env: process.env,
            getUserSecret: getUserSecretDoc,
            getUserData: getLegacyUserDoc,
          });

          if (!credResolution.ok) {
            logger.warn(
              `Skipping live WhatsApp status check for ${reminderDoc.id}: ${credResolution.reason}`
            );
          } else {
            if (credResolution.legacyFallback) {
              logger.warn(
                `Using legacy credential resolution for reminder ${reminderDoc.id} (missing whatsappInstanceId)`
              );
            }

            let phone = reminderData.mobileNumber.replace(/[^\d]/g, "");
            if (phone.length === 10) phone = "91" + phone;
            const chatId = `${phone}@c.us`;

            const liveStatus = await checkGreenApiMessageStatus({
              instanceId: credResolution.instanceId,
              apiToken: credResolution.apiToken,
              chatId,
              messageId: reminderData.whatsappMessageId,
            });

            logger.info(`Live WhatsApp status check for ${reminderDoc.id}: ${liveStatus}`);

            if (liveStatus === "read") {
              await reminderDoc.ref.update({ voiceCallStatus: "skipped", whatsappReadStatus: "read" });
              if (reminderData.eventId) {
                await db.collection("events").doc(reminderData.eventId).update({
                  reminderStatus: "whatsapp_read",
                }).catch(() => {});
              }
              logger.info(`Live status is READ → skipping voice call for reminder ${reminderDoc.id}`);
              continue;
            }
          }
        }

        // Not read after 2 min → make a Twilio voice call 📞
        try {
          const accountSid = process.env.TWILIO_ACCOUNT_SID;
          const authToken  = process.env.TWILIO_AUTH_TOKEN;
          const twilioPhone = process.env.TWILIO_PHONE_NUMBER;

          if (!accountSid || !authToken || !twilioPhone) {
            logger.warn("Twilio credentials not configured");
            continue;
          }

          const twilio = require("twilio")(accountSid, authToken);

          let phone = (reminderData.mobileNumber || "").replace(/[^\d]/g, "");
          if (phone.length === 10) phone = "91" + phone;
          const toPhone = "+" + phone;

          const twiml = buildVoiceReminderTwiml({
            personName: reminderData.personName,
            eventTitle: reminderData.eventTitle,
            eventTime: reminderData.eventTime,
            eventDescription: reminderData.eventDescription,
            eventNotes: reminderData.eventNotes,
            scheduleNoun: "schedule",
          });

          const call = await twilio.calls.create({
            from:  twilioPhone,
            to:    toPhone,
            twiml,
          });

          logger.info("Voice call initiated", {
            event: "twilio_call_initiated",
            reminderId: reminderDoc.id,
            recipient: maskPhoneForLog(toPhone),
            callSid: call.sid,
          });

          await reminderDoc.ref.update({
            voiceCallStatus:   "called",
            voiceCallAttemptAt: FieldValue.serverTimestamp(),
            voiceCallSid:      call.sid,
          });

          if (reminderData.eventId) {
            await db.collection("events").doc(reminderData.eventId).update({
              reminderStatus: "call_triggered",
              voiceCallAttemptAt: FieldValue.serverTimestamp(),
            }).catch(() => {});
          }
        } catch (callError) {
          const sanitized = sanitizeTwilioError(callError, [
            process.env.TWILIO_ACCOUNT_SID,
            process.env.TWILIO_AUTH_TOKEN,
          ]);
          logger.error("Voice call failed", {
            event: "twilio_call_failed",
            reminderId: reminderDoc.id,
            ...sanitized.logContext,
          });
          await reminderDoc.ref.update({
            voiceCallStatus:   "failed",
            voiceCallError:    sanitized.clientMessage,
            voiceCallErrorCode: sanitized.code,
            voiceCallAttemptAt: FieldValue.serverTimestamp(),
          });
          if (reminderData.eventId) {
            await db.collection("events").doc(reminderData.eventId).update({
              reminderStatus: "call_failed",
            }).catch(() => {});
          }
        }
      }
    } catch (error) {
      logger.error("Error in checkAndSendVoiceCalls:", error);
      throw error;
    }
  }
);

// ============================================================
// CALLABLE FUNCTIONS: Per-user WhatsApp Configuration (Stage A3.3.1)
// Stores custom Green API credentials strictly in server-only userSecrets/{uid}.
// NOTE: enforceAppCheck is intentionally NOT enabled yet because Firebase App Check
// is not configured in the EventFlow frontend (enabling it now would block all clients).
// Enable enforceAppCheck: true after App Check is rolled out to the web app.
// ============================================================
exports.setWhatsAppConfig = onCall(
  { region: "asia-south1" },
  createSetWhatsAppConfigHandler({
    db,
    serverTimestamp: () => FieldValue.serverTimestamp(),
    logger,
    HttpsErrorImpl: HttpsError,
  })
);

exports.getWhatsAppConfigStatus = onCall(
  { region: "asia-south1" },
  createGetWhatsAppConfigStatusHandler({
    db,
    logger,
    HttpsErrorImpl: HttpsError,
  })
);

exports.clearWhatsAppConfig = onCall(
  { region: "asia-south1" },
  createClearWhatsAppConfigHandler({
    db,
    logger,
    HttpsErrorImpl: HttpsError,
  })
);

// ============================================================
// HTTP FUNCTION: OAuth 2.1 & Agent API Foundation (Stage A5.2.3)
// Direct HTTPS Cloud Functions v2 endpoint in asia-south1 (no Vercel proxy).
// Routes:
//   POST /agent/oauth/approve
//   POST /agent/oauth/token
//   POST /agent/oauth/revoke
//   GET  /agent/v1/me
// Intended URL pattern:
//   https://asia-south1-<project-id>.cloudfunctions.net/agentApi/agent/...
// ============================================================
exports.agentApi = onRequest(
  { region: "asia-south1" },
  createAgentApiHandler({
    adminAuth,
    db,
    allowedOrigin: () => process.env.EVENTFLOW_WEB_ORIGIN,
    logger,
  })
);
