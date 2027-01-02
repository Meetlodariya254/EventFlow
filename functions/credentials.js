// Server-only Green API credential resolution, validation, and ownership helpers (Stage A3.3).
//
// SECURITY MODEL:
// - Global Green API & Twilio credentials live strictly server-side (env / future Secret Manager).
// - Per-user Green API credentials belong in server-only `userSecrets/{uid}` (rules: allow read, write: if false).
// - Dual-read from legacy `users/{uid}` exists strictly for backward compatibility until
//   Stage A4 migrates ProfileModal.jsx to authenticated server endpoints and scrubs `users/{uid}`.
// - Missing/invalid/partial credentials and Firestore lookup errors FAIL CLOSED rather than
//   silently mixing custom and global values or switching to a different account/instance.
// - Never return raw API tokens to frontend clients or logs.

const USER_SECRETS_COLLECTION = "userSecrets";
const INSTANCE_ID_RE = /^\d{4,20}$/;
// Conservative token charset blocking '/', '\\', '?', '#', '%', whitespace, and control chars
// so tokens cannot perform URL path/query injection on api.green-api.com.
const GREEN_API_TOKEN_RE = /^[A-Za-z0-9_-]{8,128}$/;
const SAFE_UID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function isSafeUid(uid) {
  return typeof uid === "string" && SAFE_UID_RE.test(uid.trim());
}

function validateGreenApiCredentials({ instanceId, apiToken } = {}) {
  const normalizedId =
    typeof instanceId === "number" && Number.isInteger(instanceId) && instanceId > 0
      ? String(instanceId)
      : typeof instanceId === "string"
        ? instanceId.trim()
        : "";
  const normalizedToken = typeof apiToken === "string" ? apiToken.trim() : "";

  if (!normalizedId && !normalizedToken) {
    return { valid: false, reason: "missing_both" };
  }
  if (!normalizedId || !normalizedToken) {
    return { valid: false, reason: "incomplete_pair" };
  }
  if (!INSTANCE_ID_RE.test(normalizedId)) {
    return { valid: false, reason: "invalid_instance_id" };
  }
  if (!GREEN_API_TOKEN_RE.test(normalizedToken)) {
    return { valid: false, reason: "invalid_api_token" };
  }
  return {
    valid: true,
    instanceId: normalizedId,
    apiToken: normalizedToken,
    reason: null,
  };
}

function hasAnyCustomGreenApiField(docData) {
  if (!docData || typeof docData !== "object") return false;
  const hasId =
    docData.greenApiInstanceId !== undefined &&
    docData.greenApiInstanceId !== null &&
    String(docData.greenApiInstanceId).trim() !== "";
  const hasToken =
    docData.greenApiToken !== undefined &&
    docData.greenApiToken !== null &&
    String(docData.greenApiToken).trim() !== "";
  return hasId || hasToken;
}

function assertCallerOwnsCredentialUid(auth, targetUid) {
  const callerUid = typeof auth?.uid === "string" ? auth.uid.trim() : "";
  const requestedUid = typeof targetUid === "string" ? targetUid.trim() : "";
  if (!callerUid || !isSafeUid(callerUid)) {
    return { ok: false, status: 401, reason: "unauthenticated" };
  }
  if (!requestedUid || !isSafeUid(requestedUid)) {
    return { ok: false, status: 400, reason: "invalid_user_id" };
  }
  if (callerUid !== requestedUid) {
    return { ok: false, status: 403, reason: "cross_user_credential_access_denied" };
  }
  return { ok: true, uid: callerUid, reason: null };
}

function toMaskedWhatsAppConfigStatus(secretData, source = "userSecrets") {
  const hasAny = hasAnyCustomGreenApiField(secretData);
  if (!hasAny) {
    return { configured: false, mode: "global", instanceIdMasked: null };
  }
  const check = validateGreenApiCredentials({
    instanceId: secretData.greenApiInstanceId,
    apiToken: secretData.greenApiToken,
  });
  if (!check.valid) {
    return { configured: false, mode: "invalid", instanceIdMasked: null };
  }
  const tail = check.instanceId.slice(-4);
  return {
    configured: true,
    mode: "custom",
    source,
    instanceIdMasked: `****${tail}`,
  };
}

function createCredentialError(reason, message) {
  const err = new Error(message || "Green API credentials are not properly configured.");
  err.code = `credentials/${reason}`;
  return err;
}

async function resolveGreenApiCredentials({
  userId,
  env = process.env,
  getUserSecret,
  getUserDoc,
} = {}) {
  const trimmedUid = typeof userId === "string" ? userId.trim() : "";

  if (userId !== undefined && userId !== null && trimmedUid !== "") {
    if (!isSafeUid(trimmedUid)) {
      return { ok: false, reason: "invalid_user_id" };
    }

    // 1. Preferred server-only collection: userSecrets/{uid}
    if (typeof getUserSecret === "function") {
      let secretDoc;
      try {
        secretDoc = await getUserSecret(trimmedUid);
      } catch (_) {
        // Fail closed: do NOT silently fall back to global or another user's credentials.
        return { ok: false, reason: "user_secret_lookup_failed" };
      }

      if (secretDoc && typeof secretDoc === "object") {
        if (secretDoc.userId !== undefined && secretDoc.userId !== trimmedUid) {
          return { ok: false, reason: "credential_owner_mismatch" };
        }
        if (hasAnyCustomGreenApiField(secretDoc)) {
          const check = validateGreenApiCredentials({
            instanceId: secretDoc.greenApiInstanceId,
            apiToken: secretDoc.greenApiToken,
          });
          if (!check.valid) {
            return {
              ok: false,
              reason:
                check.reason === "incomplete_pair"
                  ? "incomplete_custom_credentials"
                  : "invalid_custom_credentials",
            };
          }
          return {
            ok: true,
            instanceId: check.instanceId,
            apiToken: check.apiToken,
            dispatchMode: "custom",
            source: USER_SECRETS_COLLECTION,
          };
        }
      }
    }

    // 2. Temporary dual-read fallback for legacy users/{uid} docs (until Stage A4 migration).
    if (typeof getUserDoc === "function") {
      let userData;
      try {
        userData = await getUserDoc(trimmedUid);
      } catch (_) {
        // Fail closed: do NOT silently fall back to global credentials on Firestore error.
        return { ok: false, reason: "user_doc_lookup_failed" };
      }

      if (userData && typeof userData === "object") {
        if (userData.uid !== undefined && userData.uid !== trimmedUid) {
          return { ok: false, reason: "credential_owner_mismatch" };
        }
        if (hasAnyCustomGreenApiField(userData)) {
          const check = validateGreenApiCredentials({
            instanceId: userData.greenApiInstanceId,
            apiToken: userData.greenApiToken,
          });
          if (!check.valid) {
            return {
              ok: false,
              reason:
                check.reason === "incomplete_pair"
                  ? "incomplete_custom_credentials"
                  : "invalid_custom_credentials",
            };
          }
          return {
            ok: true,
            instanceId: check.instanceId,
            apiToken: check.apiToken,
            dispatchMode: "custom",
            source: "legacy_users_doc",
            legacyPlaintextSource: true,
          };
        }
      }
    }
  }

  // 3. Global server-side environment credentials (never mixed with custom values).
  const globalCheck = validateGreenApiCredentials({
    instanceId: env?.GREEN_API_INSTANCE_ID,
    apiToken: env?.GREEN_API_TOKEN,
  });
  if (!globalCheck.valid) {
    return {
      ok: false,
      reason:
        globalCheck.reason === "missing_both"
          ? "global_credentials_not_configured"
          : globalCheck.reason === "incomplete_pair"
            ? "incomplete_global_credentials"
            : "invalid_global_credentials",
    };
  }

  return {
    ok: true,
    instanceId: globalCheck.instanceId,
    apiToken: globalCheck.apiToken,
    dispatchMode: "global",
    source: "env",
  };
}

module.exports = {
  USER_SECRETS_COLLECTION,
  INSTANCE_ID_RE,
  GREEN_API_TOKEN_RE,
  isSafeUid,
  validateGreenApiCredentials,
  hasAnyCustomGreenApiField,
  assertCallerOwnsCredentialUid,
  toMaskedWhatsAppConfigStatus,
  createCredentialError,
  resolveGreenApiCredentials,
};
