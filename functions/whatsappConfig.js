// Authenticated Cloud Functions v2 callable handlers for per-user Green API config (Stage A3.3.1).
//
// SECURITY MODEL:
// - UID is derived strictly from `request.auth.uid` (never from caller-supplied payload).
// - Caller-supplied `userId` / `uid` mismatching `request.auth.uid` is rejected with `permission-denied`.
// - Credentials are stored exclusively in server-only `userSecrets/{uid}` (`allow read, write: if false`).
// - Raw API tokens and full instance IDs are NEVER returned to the frontend or written to logs.
// - Legacy `users/{uid}.greenApi*` fields are read masked (server-side dual-read) during
//   transition only; they are NEVER returned raw and NEVER automatically deleted or migrated.

const {
  USER_SECRETS_COLLECTION,
  isSafeUid,
  validateGreenApiCredentials,
  hasAnyCustomGreenApiField,
  toMaskedWhatsAppConfigStatus,
} = require("./credentials");
const { redactSensitiveText } = require("./redaction");

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function requireAuthenticatedCaller(request, HttpsErrorImpl) {
  const uid = typeof request?.auth?.uid === "string" ? request.auth.uid.trim() : "";
  if (!uid || !isSafeUid(uid)) {
    throw new HttpsErrorImpl("unauthenticated", "Authentication is required.");
  }

  const data = request?.data;
  if (data !== undefined && data !== null && !isPlainObject(data)) {
    throw new HttpsErrorImpl("invalid-argument", "Invalid request payload.");
  }

  if (isPlainObject(data)) {
    for (const key of ["userId", "uid"]) {
      if (data[key] !== undefined && data[key] !== null) {
        if (typeof data[key] !== "string" || data[key].trim() !== uid) {
          throw new HttpsErrorImpl(
            "permission-denied",
            "Cannot access another user's WhatsApp configuration."
          );
        }
      }
    }
  }

  return { uid, data: data || {} };
}

function createSetWhatsAppConfigHandler({ db, serverTimestamp, logger, HttpsErrorImpl }) {
  return async function setWhatsAppConfigHandler(request) {
    const { uid, data } = requireAuthenticatedCaller(request, HttpsErrorImpl);

    const check = validateGreenApiCredentials({
      instanceId: data.instanceId,
      apiToken: data.apiToken,
    });

    if (!check.valid) {
      const msg =
        check.reason === "missing_both" || check.reason === "incomplete_pair"
          ? "Both Instance ID and API Token are required."
          : check.reason === "invalid_instance_id"
            ? "Instance ID must contain 4 to 20 digits only."
            : "API Token format is invalid.";
      throw new HttpsErrorImpl("invalid-argument", msg);
    }

    try {
      await db
        .collection(USER_SECRETS_COLLECTION)
        .doc(uid)
        .set(
          {
            userId: uid,
            greenApiInstanceId: check.instanceId,
            greenApiToken: check.apiToken,
            updatedAt: serverTimestamp(),
          },
          { merge: true }
        );

      const status = toMaskedWhatsAppConfigStatus(
        {
          greenApiInstanceId: check.instanceId,
          greenApiToken: check.apiToken,
        },
        USER_SECRETS_COLLECTION
      );

      logger.info("Custom WhatsApp configuration saved", {
        event: "whatsapp_config_saved",
        uid,
        instanceIdMasked: status.instanceIdMasked,
      });

      return status;
    } catch (err) {
      logger.error("Failed to save custom WhatsApp configuration", {
        event: "whatsapp_config_save_failed",
        uid,
        detail: redactSensitiveText(err?.message, [check.apiToken]),
      });
      throw new HttpsErrorImpl("internal", "Failed to save WhatsApp configuration.");
    }
  };
}

function createGetWhatsAppConfigStatusHandler({ db, logger, HttpsErrorImpl }) {
  return async function getWhatsAppConfigStatusHandler(request) {
    const { uid } = requireAuthenticatedCaller(request, HttpsErrorImpl);

    try {
      const secretSnap = await db.collection(USER_SECRETS_COLLECTION).doc(uid).get();
      if (secretSnap.exists) {
        const secretData = secretSnap.data() || {};
        if (secretData.userId !== undefined && secretData.userId !== uid) {
          logger.error("Cross-owner userSecrets document detected", {
            event: "whatsapp_config_owner_mismatch",
            uid,
          });
          throw new HttpsErrorImpl(
            "permission-denied",
            "Cannot access another user's WhatsApp configuration."
          );
        }
        if (hasAnyCustomGreenApiField(secretData)) {
          return {
            ...toMaskedWhatsAppConfigStatus(secretData, USER_SECRETS_COLLECTION),
            legacyPresent: false,
          };
        }
      }

      // Temporary server-side dual-read: return masked status ONLY (never raw legacy creds).
      const userSnap = await db.collection("users").doc(uid).get();
      if (userSnap.exists) {
        const userData = userSnap.data() || {};
        if (hasAnyCustomGreenApiField(userData)) {
          return {
            ...toMaskedWhatsAppConfigStatus(userData, "legacy_users_doc"),
            legacyPresent: true,
          };
        }
      }

      return {
        configured: false,
        mode: "global",
        instanceIdMasked: null,
        legacyPresent: false,
      };
    } catch (err) {
      if (err instanceof HttpsErrorImpl) throw err;
      logger.error("Failed to read WhatsApp configuration status", {
        event: "whatsapp_config_status_failed",
        uid,
        detail: redactSensitiveText(err?.message),
      });
      throw new HttpsErrorImpl("internal", "Failed to load WhatsApp configuration status.");
    }
  };
}

function createClearWhatsAppConfigHandler({ db, logger, HttpsErrorImpl }) {
  return async function clearWhatsAppConfigHandler(request) {
    const { uid } = requireAuthenticatedCaller(request, HttpsErrorImpl);

    try {
      await db.collection(USER_SECRETS_COLLECTION).doc(uid).delete();

      // Do NOT automatically delete legacy users/{uid}.greenApi* fields in this stage.
      let legacyStatus = null;
      let legacyPresent = false;
      const userSnap = await db.collection("users").doc(uid).get();
      if (userSnap.exists) {
        const userData = userSnap.data() || {};
        if (hasAnyCustomGreenApiField(userData)) {
          legacyPresent = true;
          legacyStatus = toMaskedWhatsAppConfigStatus(userData, "legacy_users_doc");
        }
      }

      logger.info("Custom WhatsApp configuration cleared from userSecrets", {
        event: "whatsapp_config_cleared",
        uid,
        legacyPresent,
      });

      if (legacyPresent && legacyStatus) {
        return {
          cleared: true,
          ...legacyStatus,
          legacyPresent: true,
        };
      }

      return {
        cleared: true,
        configured: false,
        mode: "global",
        instanceIdMasked: null,
        legacyPresent: false,
      };
    } catch (err) {
      logger.error("Failed to clear custom WhatsApp configuration", {
        event: "whatsapp_config_clear_failed",
        uid,
        detail: redactSensitiveText(err?.message),
      });
      throw new HttpsErrorImpl("internal", "Failed to remove WhatsApp configuration.");
    }
  };
}

module.exports = {
  requireAuthenticatedCaller,
  createSetWhatsAppConfigHandler,
  createGetWhatsAppConfigStatusHandler,
  createClearWhatsAppConfigHandler,
};
