// Credential, URL, header, and provider-error redaction helpers (Stage A3.3).
// Zero external dependencies; safe for Node.js 22+ and unit testing.

const MAX_REDACTED_DETAIL_LENGTH = 300;
const GREEN_API_URL_TOKEN_RE = /(\/waInstance\d+\/[A-Za-z0-9_-]+\/)[^/?#\s"'`]+/gi;
const AUTH_HEADER_RE = /(Authorization\s*[:=]\s*(?:Bearer|Basic)\s+)[^\s,"';}]+/gi;
const BEARER_OR_BASIC_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const EVENTFLOW_SECRET_RE = /\b(ef_(?:ac|at)_)[A-Za-z0-9_-]+/g;
const TWILIO_SID_RE = /\bAC[0-9a-fA-F]{32}\b/g;
const QUERY_SECRET_RE = /([?&](?:token|apiToken|access_token|refresh_token|id_token|client_secret|authorization_code|code_verifier|code_challenge|code|auth|authToken|secret|key|password)=)[^&#\s"'`,;)\]]+/gi;
const KV_SECRET_RE = /(\b(?:apiToken|api_token|authToken|auth_token|webhookSecret|webhookUrlToken|greenApiToken|access_token|refresh_token|id_token|client_secret|authorization_code|code_verifier|code_challenge|code|token|password|secret)\b["']?\s*[:=]\s*["']?)[^"',\s}&\]]+/gi;

function redactSensitiveText(input, extraSecrets = []) {
  try {
    if (input === null || input === undefined) return "";
    let text = typeof input === "string" ? input : String(input?.message ?? "");
    if (!text) return "";

    if (Array.isArray(extraSecrets)) {
      for (const secret of extraSecrets) {
        if (typeof secret === "string") {
          const trimmed = secret.trim();
          if (trimmed.length >= 6) {
            text = text.split(trimmed).join("[REDACTED]");
          }
        }
      }
    }

    text = text
      .replace(GREEN_API_URL_TOKEN_RE, "$1[REDACTED]")
      .replace(AUTH_HEADER_RE, "$1[REDACTED]")
      .replace(BEARER_OR_BASIC_RE, "$1 [REDACTED]")
      .replace(EVENTFLOW_SECRET_RE, "$1[REDACTED]")
      .replace(TWILIO_SID_RE, "AC[REDACTED]")
      .replace(QUERY_SECRET_RE, "$1[REDACTED]")
      .replace(KV_SECRET_RE, "$1[REDACTED]")
      .replace(/\s+/g, " ")
      .trim();

    if (text.length > MAX_REDACTED_DETAIL_LENGTH) {
      return text.slice(0, MAX_REDACTED_DETAIL_LENGTH).trimEnd() + "...";
    }
    return text;
  } catch {
    return "[REDACTED_ERROR]";
  }
}

function maskPhoneForLog(value) {
  if (typeof value !== "string") return "";
  const digits = value.replace(/[^\d]/g, "");
  if (digits.length < 4) return "***";
  return `***${digits.slice(-4)}`;
}

function sanitizeGreenApiError({ err, status, result, extraSecrets = [] } = {}) {
  const httpStatus = Number.isInteger(status) ? status : null;
  const providerCode =
    typeof result?.error === "string"
      ? redactSensitiveText(result.error, extraSecrets).slice(0, 80)
      : typeof err?.code === "string"
        ? err.code
        : null;

  let code = "green_api_error";
  let clientMessage = "WhatsApp reminder could not be sent.";

  if (typeof err?.code === "string" && err.code.startsWith("credentials/")) {
    code = err.code;
    clientMessage = "WhatsApp credentials are not properly configured.";
  } else if (httpStatus === 401 || httpStatus === 403) {
    code = "green_api_auth_failed";
    clientMessage = "WhatsApp provider authentication failed.";
  } else if (httpStatus === 404) {
    code = "green_api_endpoint_not_found";
    clientMessage = "WhatsApp provider instance was not found.";
  } else if (httpStatus === 429) {
    code = "green_api_rate_limited";
    clientMessage = "WhatsApp provider rate limit reached.";
  } else if (httpStatus === 466) {
    code = "green_api_quota_exceeded";
    clientMessage = "WhatsApp provider message quota exceeded.";
  } else if (httpStatus !== null && httpStatus >= 500) {
    code = "green_api_server_error";
    clientMessage = "WhatsApp provider is temporarily unavailable.";
  } else if (httpStatus !== null && httpStatus >= 400) {
    code = "green_api_request_rejected";
    clientMessage = "WhatsApp provider rejected the request.";
  } else if (err) {
    code = "green_api_network_error";
    clientMessage = "Network error while contacting WhatsApp provider.";
  }

  const rawDetail =
    err?.message ||
    (typeof result?.message === "string" ? result.message : "") ||
    (typeof result?.error === "string" ? result.error : "");

  return {
    code,
    clientMessage,
    logContext: {
      code,
      httpStatus,
      ...(providerCode ? { providerCode } : {}),
      ...(rawDetail ? { detail: redactSensitiveText(rawDetail, extraSecrets) } : {}),
    },
  };
}

function sanitizeTwilioError(err, extraSecrets = []) {
  const twilioCode = Number.isInteger(err?.code) ? err.code : null;
  const httpStatus = Number.isInteger(err?.status) ? err.status : null;

  let code = "twilio_call_failed";
  let clientMessage = "Voice call reminder failed.";

  if (twilioCode === 20003 || httpStatus === 401) {
    code = "twilio_auth_failed";
    clientMessage = "Voice call provider authentication failed.";
  } else if (twilioCode !== null) {
    code = `twilio_error_${twilioCode}`;
    clientMessage = `Voice call reminder failed (provider code ${twilioCode}).`;
  } else if (httpStatus !== null && httpStatus >= 500) {
    code = "twilio_server_error";
    clientMessage = "Voice call provider is temporarily unavailable.";
  } else if (httpStatus === 429) {
    code = "twilio_rate_limited";
    clientMessage = "Voice call provider rate limit reached.";
  }

  return {
    code,
    clientMessage,
    logContext: {
      code,
      twilioCode,
      httpStatus,
      ...(err?.message ? { detail: redactSensitiveText(err.message, extraSecrets) } : {}),
    },
  };
}

module.exports = {
  MAX_REDACTED_DETAIL_LENGTH,
  redactSensitiveText,
  maskPhoneForLog,
  sanitizeGreenApiError,
  sanitizeTwilioError,
};
