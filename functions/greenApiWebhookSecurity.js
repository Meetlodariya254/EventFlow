// Green API webhook security validation, dispatch-identity resolution, and HTTP handler.
//
// VERIFIED GREEN API PROVIDER CONTRACT:
// - Authentication: Setting `webhookUrlToken` in Green API Console / SetSettings sends
//   `Authorization: Bearer <token>` on outgoing webhook POST requests.
//   This module accepts ONLY `Authorization: Bearer <token>` (no unverified custom
//   headers and no `?token=` query parameter that could leak secrets into HTTP logs).
// - Outgoing status events (`outgoingMessageStatus`): official statuses include
//   sent, delivered, read, failed, noAccount, suspended, noActiveSession.
// - `outgoingAPIMessageReceived`: may legitimately omit a `status` field.
// - Instance identity: Green API includes `instanceData.idInstance` on webhooks.
//
// SECURITY GUARANTEES & ROLLOUT SEMANTICS:
// 1. Auth mode (`GREEN_API_WEBHOOK_AUTH_MODE`):
//    - Default is "enforce" (fail closed: 503 if secret unconfigured, 401 if missing/invalid).
//    - Explicit opt-in "warn" mode logs auth warnings without returning 401/503 ONLY for
//      temporary rollout monitoring while setting `webhookUrlToken` in Green API Console.
// 2. Payload validation (`parseWebhookPayload` / `parsePersonalChatId`) is ALWAYS strict
//    regardless of auth mode (malformed bodies, non-string IDs/statuses, invalid statuses,
//    and empty/malformed/bare-local/group chat IDs are always rejected with 400).
// 3. Shared global instance isolation:
//    - Inbound `incomingMessageReceived` phone matching is DISABLED for reminders sent
//      via the shared global Green API instance.
//    - Inbound reply matching runs ONLY for verified custom per-user instances where
//      `whatsappInstanceId` matches `instanceData.idInstance`, `whatsappDispatchMode === "custom"`,
//      and all matched pending reminders belong to a single `userId`.
// 4. Status transition policy (`shouldApplyStatusUpdate`):
//    - Ranks: unknown/pending (0) < sent (1) < delivered (2) < read (3).
//    - "read" is terminal (never downgraded).
//    - Error states ("failed", "noaccount", "suspended", "noactivesession") never regress
//      to lower-priority "sent" (nor overwrite each other unnecessarily), but may advance
//      to stronger positive delivery proof ("delivered" or "read").
//    - "delivered" is never downgraded to "sent" or an error state.
// 5. Never logs or returns secrets, Authorization headers, or raw request URLs.

const crypto = require("crypto");
const {
  isSafeUid,
  validateGreenApiCredentials,
  hasAnyCustomGreenApiField,
} = require("./credentials");

// Explicit full country-code personal chat ID (11-15 digits per ITU-T E.164 max).
// Conservative 11-digit minimum rejects bare 10-digit local numbers without silently
// assuming country code "91" (rare 10-digit full international numbers such as
// 65XXXXXXXX would also be rejected until per-country validation is added).
const PERSONAL_CHAT_ID_RE = /^\d{11,15}@c\.us$/;
const INSTANCE_ID_RE = /^\d{4,20}$/;

const ERROR_MESSAGE_STATUSES = new Set([
  "failed",
  "noaccount",
  "suspended",
  "noactivesession",
]);

const ALLOWED_MESSAGE_STATUSES = new Set([
  "sent",
  "delivered",
  "read",
  ...ERROR_MESSAGE_STATUSES,
]);

const STATUS_RANK = Object.freeze({
  unknown: 0,
  pending: 0,
  sent: 1,
  delivered: 2,
  read: 3,
});

function timingSafeEquals(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// Matches Green API's verified `webhookUrlToken` contract: Authorization: Bearer <token>.
function extractBearerToken(req) {
  const headers = req?.headers || {};
  const authHeader = headers.authorization ?? headers.Authorization;
  if (typeof authHeader !== "string") return "";
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  return match ? match[1] : "";
}

function normalizeAuthMode(mode) {
  return String(mode || "").trim().toLowerCase() === "warn" ? "warn" : "enforce";
}

function verifyWebhookAuth(req, expectedSecret, mode = "enforce") {
  const normalizedMode = normalizeAuthMode(mode);
  const configured = typeof expectedSecret === "string" ? expectedSecret.trim() : "";

  if (!configured) {
    return {
      ok: normalizedMode === "warn",
      authenticated: false,
      wouldBlockInEnforce: true,
      mode: normalizedMode,
      status: normalizedMode === "warn" ? 200 : 503,
      warning: "webhook_secret_not_configured",
    };
  }

  const presented = extractBearerToken(req);
  if (!presented || !timingSafeEquals(presented, configured)) {
    return {
      ok: normalizedMode === "warn",
      authenticated: false,
      wouldBlockInEnforce: true,
      mode: normalizedMode,
      status: normalizedMode === "warn" ? 200 : 401,
      warning: presented ? "invalid_webhook_secret" : "missing_webhook_secret",
    };
  }

  return {
    ok: true,
    authenticated: true,
    wouldBlockInEnforce: false,
    mode: normalizedMode,
    status: 200,
    warning: null,
  };
}

function normalizePhoneDigits(value, defaultCountryCode = "") {
  if (typeof value !== "string") return "";
  const digits = value.replace(/[^\d]/g, "");
  if (digits.length === 10 && defaultCountryCode) {
    return `${defaultCountryCode}${digits}`;
  }
  if (digits.length < 10 || digits.length > 15) return "";
  return digits;
}

function parsePersonalChatId(chatId) {
  if (typeof chatId !== "string") {
    return { valid: false, phone: "", reason: "chat_id_not_string" };
  }
  const trimmed = chatId.trim();
  if (!PERSONAL_CHAT_ID_RE.test(trimmed)) {
    return { valid: false, phone: "", reason: "chat_id_malformed" };
  }
  const phone = trimmed.slice(0, -5); // strip "@c.us"; retain explicit country-code digits
  return { valid: true, phone, reason: null };
}

function normalizeInstanceId(value) {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    const str = String(value);
    return INSTANCE_ID_RE.test(str) ? str : "";
  }
  if (typeof value !== "string") return "";
  const str = value.trim();
  return INSTANCE_ID_RE.test(str) ? str : "";
}

function pickStringField(candidates, missingReason, invalidTypeReason) {
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null) continue;
    if (typeof candidate !== "string") {
      return { present: true, valid: false, value: "", reason: invalidTypeReason };
    }
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    return { present: true, valid: true, value: trimmed, reason: null };
  }
  return { present: false, valid: false, value: "", reason: missingReason };
}

// Always strict regardless of auth mode (see module header).
function parseWebhookPayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { valid: false, reason: "body_not_object" };
  }

  if (typeof body.typeWebhook !== "string" || !body.typeWebhook.trim()) {
    return { valid: false, reason: "missing_type_webhook" };
  }
  const webhookType = body.typeWebhook.trim();

  const rawInstanceId = body?.instanceData?.idInstance;
  const instanceId = normalizeInstanceId(rawInstanceId);
  const instanceIdMalformed =
    rawInstanceId !== undefined && rawInstanceId !== null && rawInstanceId !== "" && !instanceId;

  if (instanceIdMalformed) {
    return { valid: false, reason: "invalid_instance_id" };
  }

  if (
    webhookType === "outgoingMessageStatus" ||
    webhookType === "outgoingAPIMessageReceived"
  ) {
    const messageIdField = pickStringField(
      [body.idMessage, body?.messageData?.idMessage],
      "missing_message_id",
      "invalid_message_id_type"
    );
    if (!messageIdField.valid) {
      return { valid: false, reason: messageIdField.reason };
    }

    const statusField = pickStringField(
      [body.status, body?.statusData?.status, body.statusMessage],
      "missing_message_status",
      "invalid_message_status_type"
    );

    if (!statusField.present) {
      if (webhookType === "outgoingAPIMessageReceived") {
        return {
          valid: true,
          webhookType,
          instanceId,
          instanceIdMalformed: false,
          messageId: messageIdField.value,
          status: "",
          statusMissing: true,
          senderPhone: "",
        };
      }
      return { valid: false, reason: "missing_message_status" };
    }

    if (!statusField.valid) {
      return { valid: false, reason: statusField.reason };
    }

    const status = statusField.value.toLowerCase();
    if (!ALLOWED_MESSAGE_STATUSES.has(status)) {
      return { valid: false, reason: "invalid_message_status" };
    }

    return {
      valid: true,
      webhookType,
      instanceId,
      instanceIdMalformed: false,
      messageId: messageIdField.value,
      status,
      statusMissing: false,
      senderPhone: "",
    };
  }

  if (webhookType === "incomingMessageReceived") {
    const parsedChat = parsePersonalChatId(body?.senderData?.chatId);
    if (!parsedChat.valid) {
      return { valid: false, reason: parsedChat.reason };
    }
    return {
      valid: true,
      webhookType,
      instanceId,
      instanceIdMalformed: false,
      messageId: "",
      status: "",
      statusMissing: false,
      senderPhone: parsedChat.phone,
    };
  }

  // Other legitimate Green API events (e.g., stateInstanceChanged, deviceInfo,
  // incomingCall, outgoingMessageReceived) are acknowledged safely without side effects.
  return {
    valid: true,
    webhookType,
    instanceId,
    instanceIdMalformed: false,
    messageId: "",
    status: "",
    statusMissing: false,
    senderPhone: "",
    ignored: true,
  };
}

function isInstanceAuthorizedForReminder({
  webhookInstanceId,
  reminderInstanceId,
  reminderDispatchMode,
  globalInstanceId,
  mode = "enforce",
}) {
  const normalizedMode = normalizeAuthMode(mode);
  const normalizedReminder = normalizeInstanceId(reminderInstanceId);
  const normalizedGlobal = normalizeInstanceId(globalInstanceId);
  const expectedInstance = normalizedReminder || normalizedGlobal;
  const incomingInstance = normalizeInstanceId(webhookInstanceId);
  const isGlobalDispatch =
    reminderDispatchMode === "global" ||
    (!normalizedReminder && Boolean(normalizedGlobal));

  if (!expectedInstance || !incomingInstance) {
    return {
      allowed: normalizedMode === "warn" && !incomingInstance && Boolean(expectedInstance),
      wouldBlockInEnforce: true,
      isSharedGlobalInstance: false,
      tenantIsolated: false,
      warning: !incomingInstance ? "missing_webhook_instance_id" : "missing_expected_instance_id",
    };
  }

  if (incomingInstance !== expectedInstance) {
    // Explicit mismatch between two valid instance IDs is NEVER allowed to mutate data.
    return {
      allowed: false,
      wouldBlockInEnforce: true,
      isSharedGlobalInstance: false,
      tenantIsolated: false,
      warning: "instance_id_mismatch",
    };
  }

  if (isGlobalDispatch) {
    return {
      allowed: true,
      wouldBlockInEnforce: false,
      isSharedGlobalInstance: true,
      tenantIsolated: false,
      warning: "shared_global_instance_not_tenant_isolated",
    };
  }

  return {
    allowed: true,
    wouldBlockInEnforce: false,
    isSharedGlobalInstance: false,
    tenantIsolated: true,
    warning: null,
  };
}

function matchesReminderPhone({
  senderPhone,
  reminderMobileNumber,
  reminderDefaultCountryCode = "91",
}) {
  // senderPhone must already carry an explicit full country code (11-15 digits).
  const normalizedSender = normalizePhoneDigits(senderPhone, "");
  if (!normalizedSender || normalizedSender.length < 11) return false;

  // reminderMobileNumber may still be a stored 10-digit local number in Firestore.
  const normalizedReminder = normalizePhoneDigits(
    reminderMobileNumber,
    reminderDefaultCountryCode
  );
  if (!normalizedReminder) return false;

  return normalizedSender === normalizedReminder;
}

function getEffectiveCurrentStatus(reminderData = {}) {
  const readStatus =
    typeof reminderData.whatsappReadStatus === "string"
      ? reminderData.whatsappReadStatus.trim().toLowerCase()
      : "";
  if (readStatus && readStatus !== "unknown" && readStatus !== "pending") {
    return readStatus;
  }
  const sendStatus =
    typeof reminderData.whatsappStatus === "string"
      ? reminderData.whatsappStatus.trim().toLowerCase()
      : "";
  return sendStatus || "unknown";
}

function shouldApplyStatusUpdate(currentStatus, nextStatus) {
  const curr = typeof currentStatus === "string" ? currentStatus.trim().toLowerCase() : "unknown";
  const next = typeof nextStatus === "string" ? nextStatus.trim().toLowerCase() : "";
  if (!ALLOWED_MESSAGE_STATUSES.has(next)) return false;

  // "read" is terminal.
  if (curr === "read") return false;

  // Error states never regress to "sent" or bounce between error values,
  // but may advance to stronger positive delivery proof ("delivered" or "read").
  if (ERROR_MESSAGE_STATUSES.has(curr)) {
    return next === "delivered" || next === "read";
  }

  // Error states never downgrade "delivered".
  if (ERROR_MESSAGE_STATUSES.has(next)) {
    return curr !== "delivered";
  }

  const currRank = STATUS_RANK[curr] ?? 0;
  const nextRank = STATUS_RANK[next] ?? 0;
  return nextRank > currRank;
}

function buildSentReminderUpdate({ messageId, instanceId, dispatchMode, sentAt }) {
  const normalizedInstance = normalizeInstanceId(instanceId);
  const mode = dispatchMode === "custom" ? "custom" : "global";
  return {
    whatsappStatus: "sent",
    whatsappMessageId: messageId,
    ...(normalizedInstance ? { whatsappInstanceId: normalizedInstance } : {}),
    whatsappDispatchMode: mode,
    whatsappSentAt: sentAt,
  };
}

// Ensures status checks use the originally recorded dispatch identity instead of
// silently falling back to a different global or modified custom instance.
// Checks server-only `getUserSecret` before temporary legacy `getUserData`.
async function resolveStatusCheckCredentials({
  reminderData,
  env = process.env,
  getUserSecret,
  getUserData,
}) {
  const globalCheck = validateGreenApiCredentials({
    instanceId: env?.GREEN_API_INSTANCE_ID,
    apiToken: env?.GREEN_API_TOKEN,
  });

  const recordedInstanceId = normalizeInstanceId(reminderData?.whatsappInstanceId);
  const recordedMode =
    reminderData?.whatsappDispatchMode === "custom" || reminderData?.whatsappDispatchMode === "global"
      ? reminderData.whatsappDispatchMode
      : "";

  async function resolveCustomForUid(uid, requiredInstanceId) {
    if (!isSafeUid(uid)) {
      return { ok: false, reason: "invalid_user_id" };
    }

    // 1. Server-only userSecrets/{uid}
    if (typeof getUserSecret === "function") {
      let secretDoc;
      try {
        secretDoc = await getUserSecret(uid);
      } catch (_) {
        return { ok: false, reason: "recorded_custom_instance_lookup_failed" };
      }
      if (secretDoc && typeof secretDoc === "object") {
        if (secretDoc.userId !== undefined && secretDoc.userId !== uid) {
          return { ok: false, reason: "credential_owner_mismatch" };
        }
        if (hasAnyCustomGreenApiField(secretDoc)) {
          const check = validateGreenApiCredentials({
            instanceId: secretDoc.greenApiInstanceId,
            apiToken: secretDoc.greenApiToken,
          });
          if (!check.valid) {
            return { ok: false, reason: "invalid_custom_credentials" };
          }
          if (!requiredInstanceId || check.instanceId === requiredInstanceId) {
            return {
              ok: true,
              instanceId: check.instanceId,
              apiToken: check.apiToken,
              dispatchMode: "custom",
              source: "userSecrets",
            };
          }
          return { ok: false, reason: "recorded_custom_instance_mismatch" };
        }
      }
    }

    // 2. Temporary legacy users/{uid} fallback (until Stage A4 completes).
    if (typeof getUserData === "function") {
      let userData;
      try {
        userData = await getUserData(uid);
      } catch (_) {
        return { ok: false, reason: "recorded_custom_instance_lookup_failed" };
      }
      if (userData && typeof userData === "object") {
        if (userData.uid !== undefined && userData.uid !== uid) {
          return { ok: false, reason: "credential_owner_mismatch" };
        }
        if (hasAnyCustomGreenApiField(userData)) {
          const check = validateGreenApiCredentials({
            instanceId: userData.greenApiInstanceId,
            apiToken: userData.greenApiToken,
          });
          if (!check.valid) {
            return { ok: false, reason: "invalid_custom_credentials" };
          }
          if (!requiredInstanceId || check.instanceId === requiredInstanceId) {
            return {
              ok: true,
              instanceId: check.instanceId,
              apiToken: check.apiToken,
              dispatchMode: "custom",
              source: "legacy_users_doc",
              legacyPlaintextSource: true,
            };
          }
          return { ok: false, reason: "recorded_custom_instance_mismatch" };
        }
      }
    }

    return { ok: false, notFound: true, reason: "recorded_custom_instance_mismatch" };
  }

  // New reminders always persist whatsappInstanceId (and whatsappDispatchMode).
  if (
    reminderData?.whatsappInstanceId !== undefined &&
    reminderData?.whatsappInstanceId !== null &&
    reminderData?.whatsappInstanceId !== ""
  ) {
    if (!recordedInstanceId) {
      return { ok: false, reason: "recorded_instance_id_invalid" };
    }

    if (recordedMode === "global") {
      if (globalCheck.valid && globalCheck.instanceId === recordedInstanceId) {
        return {
          ok: true,
          instanceId: recordedInstanceId,
          apiToken: globalCheck.apiToken,
          dispatchMode: "global",
          source: "env",
        };
      }
      return { ok: false, reason: "recorded_global_instance_mismatch" };
    }

    if (recordedMode === "custom") {
      if (!reminderData.userId || (typeof getUserSecret !== "function" && typeof getUserData !== "function")) {
        return { ok: false, reason: "recorded_custom_instance_unavailable" };
      }
      const customRes = await resolveCustomForUid(reminderData.userId, recordedInstanceId);
      return customRes.ok ? customRes : { ok: false, reason: customRes.reason };
    }

    // Reminder has whatsappInstanceId but predates whatsappDispatchMode.
    if (reminderData.userId && (typeof getUserSecret === "function" || typeof getUserData === "function")) {
      const customRes = await resolveCustomForUid(reminderData.userId, recordedInstanceId);
      if (customRes.ok) return customRes;
      if (!customRes.notFound) {
        return { ok: false, reason: customRes.reason };
      }
    }
    if (globalCheck.valid && globalCheck.instanceId === recordedInstanceId) {
      return {
        ok: true,
        instanceId: recordedInstanceId,
        apiToken: globalCheck.apiToken,
        dispatchMode: "global",
        source: "env",
      };
    }
    return { ok: false, reason: "recorded_instance_mismatch" };
  }

  // Backward compatibility ONLY for legacy reminders created before Stage A3.1.
  if (reminderData?.userId && (typeof getUserSecret === "function" || typeof getUserData === "function")) {
    const customRes = await resolveCustomForUid(reminderData.userId, null);
    if (customRes.ok) {
      return { ...customRes, legacyFallback: true };
    }
    if (!customRes.notFound) {
      // Fail closed on lookup error, owner mismatch, or invalid custom creds.
      return { ok: false, reason: customRes.reason };
    }
  }

  if (globalCheck.valid) {
    return {
      ok: true,
      instanceId: globalCheck.instanceId,
      apiToken: globalCheck.apiToken,
      dispatchMode: "global",
      source: "env",
      legacyFallback: true,
    };
  }

  return { ok: false, reason: "credentials_not_configured" };
}

function createGreenApiWebhookHandler({
  db,
  serverTimestamp,
  logger,
  getConfig = () => ({
    webhookSecret: process.env.GREEN_API_WEBHOOK_SECRET,
    authMode: process.env.GREEN_API_WEBHOOK_AUTH_MODE,
    globalInstanceId: process.env.GREEN_API_INSTANCE_ID,
  }),
}) {
  return async function greenApiWebhookHandler(req, res) {
    if (req.method !== "POST") {
      res.status(405).send("Method Not Allowed");
      return;
    }

    const config = getConfig() || {};
    const authMode = normalizeAuthMode(config.authMode);
    const authResult = verifyWebhookAuth(req, config.webhookSecret, authMode);

    if (!authResult.ok) {
      logger.warn("Green API webhook authentication rejected", {
        event: "green_api_webhook_auth_rejected",
        reason: authResult.warning,
        mode: authResult.mode,
      });
      res.status(authResult.status).send(
        authResult.status === 503 ? "Webhook Auth Not Configured" : "Unauthorized"
      );
      return;
    }

    if (authResult.warning) {
      logger.warn("Green API webhook auth warning (warn mode)", {
        event: "green_api_webhook_auth_warning",
        reason: authResult.warning,
        mode: authResult.mode,
      });
    }

    const parsed = parseWebhookPayload(req.body);
    if (!parsed.valid) {
      logger.warn("Green API webhook payload rejected", {
        event: "green_api_webhook_payload_rejected",
        reason: parsed.reason,
      });
      res.status(400).send("Bad Request");
      return;
    }

    if (parsed.ignored) {
      logger.info("Green API webhook event ignored", {
        event: "green_api_webhook_ignored",
        webhookType: parsed.webhookType,
      });
      res.status(200).send("OK");
      return;
    }

    try {
      const globalInstanceId = normalizeInstanceId(config.globalInstanceId);

      if (
        parsed.webhookType === "outgoingMessageStatus" ||
        parsed.webhookType === "outgoingAPIMessageReceived"
      ) {
        if (parsed.statusMissing) {
          logger.info("Green API outgoing API message notification acknowledged", {
            event: "green_api_outgoing_api_ack",
            messageId: parsed.messageId,
          });
          res.status(200).send("OK");
          return;
        }

        const remindersSnapshot = await db
          .collection("reminders")
          .where("whatsappMessageId", "==", parsed.messageId)
          .limit(2)
          .get();

        if (remindersSnapshot.empty) {
          res.status(200).send("OK");
          return;
        }

        if (remindersSnapshot.docs.length > 1) {
          logger.error("Ambiguous duplicate whatsappMessageId across reminders", {
            event: "green_api_ambiguous_message_id",
            messageId: parsed.messageId,
          });
          res.status(200).send("OK");
          return;
        }

        const reminderDoc = remindersSnapshot.docs[0];
        const reminderData = reminderDoc.data() || {};

        const instanceCheck = isInstanceAuthorizedForReminder({
          webhookInstanceId: parsed.instanceId,
          reminderInstanceId: reminderData.whatsappInstanceId,
          reminderDispatchMode: reminderData.whatsappDispatchMode,
          globalInstanceId,
          mode: authMode,
        });

        if (!instanceCheck.allowed) {
          logger.warn("Green API webhook instance rejected for reminder", {
            event: "green_api_webhook_instance_rejected",
            reason: instanceCheck.warning,
            reminderId: reminderDoc.id,
          });
          res.status(403).send("Forbidden");
          return;
        }

        if (instanceCheck.warning) {
          logger.warn("Green API webhook instance warning", {
            event: "green_api_webhook_instance_warning",
            reason: instanceCheck.warning,
            reminderId: reminderDoc.id,
          });
        }

        const effectiveCurrent = getEffectiveCurrentStatus(reminderData);
        if (!shouldApplyStatusUpdate(effectiveCurrent, parsed.status)) {
          logger.info("Green API status update skipped (regression or duplicate)", {
            event: "green_api_status_skipped",
            reminderId: reminderDoc.id,
            currentStatus: effectiveCurrent,
            nextStatus: parsed.status,
          });
          res.status(200).send("OK");
          return;
        }

        const updates = {
          whatsappReadStatus: parsed.status,
          whatsappStatusUpdatedAt: serverTimestamp(),
        };
        if (parsed.status === "read" && reminderData.voiceCallStatus === "pending") {
          updates.voiceCallStatus = "skipped";
        }
        await reminderDoc.ref.update(updates);

        if (reminderData.eventId) {
          await db
            .collection("events")
            .doc(reminderData.eventId)
            .update({
              reminderStatus:
                parsed.status === "read" ? "whatsapp_read" : `whatsapp_${parsed.status}`,
            })
            .catch(() => {});
        }

        logger.info("Green API reminder status updated", {
          event: "green_api_status_updated",
          reminderId: reminderDoc.id,
          status: parsed.status,
        });
        res.status(200).send("OK");
        return;
      }

      if (parsed.webhookType === "incomingMessageReceived") {
        // Without a validated instance ID we cannot attribute the reply safely.
        if (!parsed.instanceId) {
          logger.warn("Incoming WhatsApp reply ignored (missing instanceId)", {
            event: "green_api_reply_missing_instance_id",
          });
          res.status(200).send("OK");
          return;
        }

        // Never use phone-number matching to suppress voice calls for reminders sent
        // through the shared global Green API instance.
        if (globalInstanceId && parsed.instanceId === globalInstanceId) {
          logger.info("Incoming reply ignored on shared global instance", {
            event: "green_api_reply_ignored_shared_global",
          });
          res.status(200).send("OK");
          return;
        }

        const customPendingSnapshot = await db
          .collection("reminders")
          .where("whatsappInstanceId", "==", parsed.instanceId)
          .where("voiceCallStatus", "==", "pending")
          .get();

        const candidates = [];
        const matchedUsers = new Set();

        for (const docSnap of customPendingSnapshot.docs) {
          const rData = docSnap.data() || {};
          if (rData.whatsappDispatchMode !== "custom") continue;
          if (rData.whatsappInstanceId !== parsed.instanceId) continue;
          if (rData.voiceCallStatus !== "pending") continue;
          if (
            matchesReminderPhone({
              senderPhone: parsed.senderPhone,
              reminderMobileNumber: rData.mobileNumber,
              reminderDefaultCountryCode: "91",
            })
          ) {
            candidates.push({ docSnap, rData });
            if (rData.userId) matchedUsers.add(rData.userId);
          }
        }

        // Refuse to suppress if the same custom instanceId appears across multiple tenants.
        if (matchedUsers.size > 1) {
          logger.error("Custom Green API instance matched reminders from multiple users", {
            event: "green_api_reply_cross_tenant_blocked",
          });
          res.status(200).send("OK");
          return;
        }

        for (const { docSnap, rData } of candidates) {
          if (rData.whatsappReadStatus === "read") continue;
          await docSnap.ref.update({
            whatsappReadStatus: "read",
            voiceCallStatus: "skipped",
            whatsappStatusUpdatedAt: serverTimestamp(),
          });
          if (rData.eventId) {
            await db
              .collection("events")
              .doc(rData.eventId)
              .update({ reminderStatus: "whatsapp_read" })
              .catch(() => {});
          }
          logger.info("Incoming reply on custom instance marked reminder read", {
            event: "green_api_reply_marked_read",
            reminderId: docSnap.id,
          });
        }
      }

      res.status(200).send("OK");
    } catch (error) {
      logger.error("Error in greenApiWebhook", {
        event: "green_api_webhook_error",
        message: error?.message || "unknown_error",
      });
      res.status(500).send("Internal Server Error");
    }
  };
}

module.exports = {
  ALLOWED_MESSAGE_STATUSES,
  ERROR_MESSAGE_STATUSES,
  timingSafeEquals,
  extractBearerToken,
  normalizeAuthMode,
  verifyWebhookAuth,
  normalizePhoneDigits,
  parsePersonalChatId,
  normalizeInstanceId,
  parseWebhookPayload,
  isInstanceAuthorizedForReminder,
  matchesReminderPhone,
  getEffectiveCurrentStatus,
  shouldApplyStatusUpdate,
  buildSentReminderUpdate,
  resolveStatusCheckCredentials,
  createGreenApiWebhookHandler,
};
