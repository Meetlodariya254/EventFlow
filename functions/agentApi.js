// OAuth 2.1 Authorization Code + PKCE (S256) backend router for EventFlow's local
// AI Agent integration (Stage A5.2.3).
//
// Hosting: Firebase Cloud Functions v2 `onRequest` in `asia-south1` (direct HTTPS).
// Routes:
//   POST /agent/oauth/approve
//   POST /agent/oauth/token
//   POST /agent/oauth/revoke
//   GET  /agent/v1/me
//   GET  /agent/v1/events
//   GET  /agent/v1/events/:id
//   GET  /agent/v1/reminders
//   GET  /agent/v1/events/:id/reminders
//
// Note on audit-log durability policy:
// - Security-critical grants (`oauth_approval_succeeded`, `oauth_token_issued`) are
//   written inside the same atomic Firestore transaction as the code/token mutation
//   so they succeed or roll back together (fail closed without stranding state).
// - Secondary/error audit events (`oauth_approval_denied`, `oauth_code_exchange_failed`,
//   `oauth_token_revoked`, `agent_me_read`, `rate_limit_exceeded`) log safely in a
//   guarded write so audit unavailability never exposes sensitive data or breaks
//   RFC 7009 revocation idempotency.

const crypto = require("node:crypto");
const { URL } = require("node:url");
const { Timestamp, FieldPath } = require("firebase-admin/firestore");
const {
  AUTH_CODE_TTL_SECONDS,
  ACCESS_TOKEN_TTL_SECONDS,
  PKCE_CHALLENGE_METHOD,
  generateAuthorizationCode,
  validateAuthorizationCode,
  generateAccessToken,
  validateAccessToken,
  validateCodeVerifier,
  validateCodeChallenge,
  verifyCodeChallenge,
  validateState,
  validateLoopbackRedirectUri,
  validateRequestedScopes,
  validatePublicClientConfig,
  sha256Hex,
} = require("./oauth");
const { redactSensitiveText } = require("./redaction");

const OAUTH_CLIENTS_COLLECTION = "oauthClients";
const OAUTH_AUTH_CODES_COLLECTION = "oauthAuthCodes";
const AGENT_ACCESS_TOKENS_COLLECTION = "agentAccessTokens";
const OAUTH_RATE_LIMITS_COLLECTION = "oauthRateLimits";
const AGENT_AUDIT_LOGS_COLLECTION = "agentAuditLogs";
const EVENTS_COLLECTION = "events";
const REMINDERS_COLLECTION = "reminders";

const MAX_BODY_BYTES = 4096;
const DEFAULT_PAGE_LIMIT = 20;
const MAX_PAGE_LIMIT = 50;
const MAX_CURSOR_LENGTH = 512;
const RECENT_AUTH_WINDOW_SECONDS = 900; // 15 minutes
const MAX_FUTURE_AUTH_SKEW_SECONDS = 60;
const AUTH_CODE_TTL_MS = AUTH_CODE_TTL_SECONDS * 1000;
const AUTH_CODE_CLEANUP_TTL_MS = 60 * 60 * 1000; // 1 hour
const ACCESS_TOKEN_TTL_MS = ACCESS_TOKEN_TTL_SECONDS * 1000;
const ACCESS_TOKEN_CLEANUP_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const AUDIT_LOG_CLEANUP_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 days

const SAFE_UID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const SAFE_DOC_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const SAFE_CLIENT_ID_RE = /^[a-z0-9][a-z0-9_-]{2,63}$/;
const POSITIVE_INT_RE = /^[1-9]\d*$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

const ALLOWED_WHATSAPP_STATUS_FILTERS = new Set(["pending", "sent", "failed"]);
const ALLOWED_VOICE_CALL_STATUS_FILTERS = new Set(["pending", "called", "skipped", "failed"]);
const EVENT_LIST_QUERY_KEYS = new Set(["limit", "cursor"]);
const REMINDER_LIST_QUERY_KEYS = new Set(["limit", "cursor", "whatsappStatus", "voiceCallStatus"]);
const EVENT_DETAIL_ROUTE_RE = /^\/agent\/v1\/events\/([^/]+)$/;
const EVENT_REMINDERS_ROUTE_RE = /^\/agent\/v1\/events\/([^/]+)\/reminders$/;

const RATE_LIMITS = Object.freeze({
  approve: Object.freeze({ max: 10, windowMs: 15 * 60 * 1000 }),
  approveDenyIp: Object.freeze({ max: 30, windowMs: 15 * 60 * 1000 }),
  tokenClientIp: Object.freeze({ max: 20, windowMs: 60 * 1000 }),
  tokenCode: Object.freeze({ max: 5, windowMs: 60 * 1000 }),
  revokeIp: Object.freeze({ max: 30, windowMs: 60 * 1000 }),
  meToken: Object.freeze({ max: 60, windowMs: 60 * 1000 }),
});

const APPROVE_BODY_KEYS = new Set([
  "client_id",
  "redirect_uri",
  "response_type",
  "scope",
  "state",
  "code_challenge",
  "code_challenge_method",
  "decision",
]);

const TOKEN_BODY_KEYS = new Set([
  "grant_type",
  "code",
  "code_verifier",
  "redirect_uri",
  "client_id",
]);

const REVOKE_BODY_KEYS = new Set(["token"]);

function defaultLogger() {
  return {
    info() {},
    warn() {},
    error() {},
  };
}

function setBaseSecurityHeaders(res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Vary", "Origin");
}

function sendJson(res, status, payload, extraHeaders = {}) {
  setBaseSecurityHeaders(res);
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  for (const [k, v] of Object.entries(extraHeaders)) {
    res.setHeader(k, v);
  }
  res.status(status).json(payload);
}

function resolveHeader(req, name) {
  const headers = req?.headers || {};
  const lower = name.toLowerCase();
  const value = headers[lower] ?? headers[name];
  if (typeof value === "string") return value;
  return "";
}

function extractBearerToken(req) {
  const header = resolveHeader(req, "authorization").trim();
  if (!header) return { present: false, token: "", malformed: false };
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  if (!match) return { present: true, token: "", malformed: true };
  return { present: true, token: match[1], malformed: false };
}

function validateConfiguredOrigin(rawValue) {
  if (typeof rawValue !== "string") return null;
  const trimmed = rawValue.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username !== "" || parsed.password !== "") return null;
  if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") return null;
  if (parsed.origin !== trimmed) return null;
  return parsed.origin;
}

// Use only the runtime-provided request IP (`req.ip`), never arbitrary X-Forwarded-For headers.
function getTrustedIpHash(req) {
  const rawIp =
    typeof req?.ip === "string" && req.ip.trim()
      ? req.ip.trim()
      : typeof req?.socket?.remoteAddress === "string" && req.socket.remoteAddress.trim()
        ? req.socket.remoteAddress.trim()
        : "unknown";
  return sha256Hex(`ip:${rawIp}`);
}

function normalizeRoutePath(req) {
  if (typeof req?.path === "string" && req.path.length > 0) {
    return req.path;
  }
  try {
    return new URL(req?.url || "/", "https://agent.invalid").pathname;
  } catch {
    return "/";
  }
}

function hasQueryParams(req) {
  const rawUrl = typeof req?.url === "string" ? req.url : "";
  if (rawUrl.includes("?")) {
    const query = rawUrl.slice(rawUrl.indexOf("?") + 1).split("#")[0];
    if (query.length > 0) return true;
  }
  if (req?.query && typeof req.query === "object" && Object.keys(req.query).length > 0) {
    return true;
  }
  return false;
}

function parseStrictQueryParams(req, allowedKeys) {
  const rawUrl = typeof req?.url === "string" ? req.url : "";
  const data = Object.create(null);

  if (rawUrl.includes("?")) {
    const query = rawUrl.slice(rawUrl.indexOf("?") + 1).split("#")[0];
    if (query.length > 0) {
      const parts = query.split("&");
      for (const part of parts) {
        if (!part) {
          return { ok: false, description: "Malformed query string." };
        }
        const eqIndex = part.indexOf("=");
        if (eqIndex <= 0) {
          return { ok: false, description: "Malformed query parameter." };
        }
        let key;
        let value;
        try {
          key = decodeURIComponent(part.slice(0, eqIndex).replace(/\+/g, " "));
          value = decodeURIComponent(part.slice(eqIndex + 1).replace(/\+/g, " "));
        } catch {
          return { ok: false, description: "Malformed query encoding." };
        }
        if (!allowedKeys.has(key)) {
          return { ok: false, description: "Unsupported query parameter." };
        }
        if (Object.prototype.hasOwnProperty.call(data, key)) {
          return { ok: false, description: "Duplicate query parameter." };
        }
        data[key] = value;
      }
    }
    return { ok: true, data };
  }

  if (req?.query && typeof req.query === "object") {
    for (const [key, value] of Object.entries(req.query)) {
      if (!allowedKeys.has(key)) {
        return { ok: false, description: "Unsupported query parameter." };
      }
      if (typeof value !== "string") {
        return { ok: false, description: "Invalid query parameter value." };
      }
      data[key] = value;
    }
  }

  return { ok: true, data };
}

function parsePaginationLimit(rawLimit) {
  if (rawLimit === undefined) return { ok: true, limit: DEFAULT_PAGE_LIMIT };
  if (typeof rawLimit !== "string" || !POSITIVE_INT_RE.test(rawLimit)) {
    return { ok: false, description: "limit must be an integer between 1 and 50." };
  }
  const num = Number(rawLimit);
  if (!Number.isSafeInteger(num) || num < 1 || num > MAX_PAGE_LIMIT) {
    return { ok: false, description: "limit must be an integer between 1 and 50." };
  }
  return { ok: true, limit: num };
}

function encodeCursor({ uid, route, filtersHash, lastId }) {
  return Buffer.from(
    JSON.stringify({ v: 1, uid, route, filtersHash, lastId }),
    "utf8"
  ).toString("base64url");
}

function decodeAndValidateCursor(rawCursor, { uid, route, filtersHash }) {
  if (rawCursor === undefined) return { ok: true, lastId: null };
  if (
    typeof rawCursor !== "string" ||
    rawCursor.length === 0 ||
    rawCursor.length > MAX_CURSOR_LENGTH ||
    !BASE64URL_RE.test(rawCursor)
  ) {
    return { ok: false, description: "Invalid pagination cursor." };
  }
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(rawCursor, "base64url").toString("utf8"));
  } catch {
    return { ok: false, description: "Invalid pagination cursor." };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, description: "Invalid pagination cursor." };
  }
  const keys = Object.keys(parsed);
  if (
    keys.length !== 5 ||
    parsed.v !== 1 ||
    parsed.uid !== uid ||
    parsed.route !== route ||
    parsed.filtersHash !== filtersHash ||
    typeof parsed.lastId !== "string" ||
    !SAFE_DOC_ID_RE.test(parsed.lastId)
  ) {
    return { ok: false, description: "Invalid pagination cursor." };
  }
  return { ok: true, lastId: parsed.lastId };
}

function decodeSafeDocIdParam(rawId) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawId);
  } catch {
    return null;
  }
  if (!SAFE_DOC_ID_RE.test(decoded)) return null;
  return decoded;
}

function toIsoOrNull(value) {
  if (value === null || value === undefined) return null;
  if (typeof value?.toDate === "function") {
    const d = value.toDate();
    return d instanceof Date && !Number.isNaN(d.getTime()) ? d.toISOString() : null;
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  return null;
}

// Explicit Event allowlist: excludes mobileNumber, personEmail, legacy email, userId,
// and any internal/provider fields. Never returns doc.data() directly.
function serializeEvent(id, data = {}) {
  return {
    id,
    title: typeof data.title === "string" ? data.title : "",
    date: toIsoOrNull(data.date),
    startTime: typeof data.startTime === "string" ? data.startTime : null,
    endTime: typeof data.endTime === "string" && data.endTime !== "" ? data.endTime : null,
    description: typeof data.description === "string" ? data.description : "",
    notes: typeof data.notes === "string" ? data.notes : "",
    personName: typeof data.personName === "string" ? data.personName : null,
    category: typeof data.category === "string" ? data.category : null,
    eventDateTimeUTC: toIsoOrNull(data.eventDateTimeUTC),
    reminderStatus: typeof data.reminderStatus === "string" ? data.reminderStatus : null,
    whatsappSentAt: toIsoOrNull(data.whatsappSentAt),
    voiceCallAttemptAt: toIsoOrNull(data.voiceCallAttemptAt),
    createdAt: toIsoOrNull(data.createdAt),
    updatedAt: toIsoOrNull(data.updatedAt),
  };
}

// Explicit Reminder allowlist: excludes mobileNumber, whatsappInstanceId,
// whatsappDispatchMode, whatsappMessageId, whatsappError/Code, voiceCallSid,
// voiceCallError/Code, seenOnWebsite, internal dispatch/claim states (`calling`,
// `dispatch_unknown` -> exposed as `unknown`), and any credentials/payloads.
function serializeReminder(id, data = {}) {
  const rawVoiceStatus = typeof data.voiceCallStatus === "string" ? data.voiceCallStatus : "pending";
  const publicVoiceStatus = ALLOWED_VOICE_CALL_STATUS_FILTERS.has(rawVoiceStatus)
    ? rawVoiceStatus
    : "unknown";
  return {
    id,
    eventId: typeof data.eventId === "string" ? data.eventId : null,
    eventTitle: typeof data.eventTitle === "string" ? data.eventTitle : null,
    eventDate: toIsoOrNull(data.eventDate),
    eventTime: typeof data.eventTime === "string" ? data.eventTime : null,
    whatsappStatus: typeof data.whatsappStatus === "string" ? data.whatsappStatus : "pending",
    whatsappReadStatus: typeof data.whatsappReadStatus === "string" ? data.whatsappReadStatus : "unknown",
    whatsappSentAt: toIsoOrNull(data.whatsappSentAt),
    whatsappStatusUpdatedAt: toIsoOrNull(data.whatsappStatusUpdatedAt),
    voiceCallStatus: publicVoiceStatus,
    voiceCallAttemptAt: toIsoOrNull(data.voiceCallAttemptAt),
    createdAt: toIsoOrNull(data.createdAt),
  };
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    if (Buffer.isBuffer(req?.rawBody)) {
      if (req.rawBody.length > MAX_BODY_BYTES) {
        reject({ code: "payload_too_large" });
        return;
      }
      resolve(req.rawBody);
      return;
    }

    if (typeof req?.rawBody === "string") {
      const buf = Buffer.from(req.rawBody, "utf8");
      if (buf.length > MAX_BODY_BYTES) {
        reject({ code: "payload_too_large" });
        return;
      }
      resolve(buf);
      return;
    }

    if (typeof req?.on === "function") {
      const chunks = [];
      let total = 0;
      let aborted = false;

      req.on("data", (chunk) => {
        if (aborted) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > MAX_BODY_BYTES) {
          aborted = true;
          reject({ code: "payload_too_large" });
          return;
        }
        chunks.push(buf);
      });
      req.on("end", () => {
        if (!aborted) resolve(Buffer.concat(chunks));
      });
      req.on("error", () => {
        if (!aborted) reject({ code: "invalid_body" });
      });
      return;
    }

    resolve(Buffer.alloc(0));
  });
}

// Detects duplicate top-level JSON object keys before trusting JSON.parse output.
function hasDuplicateTopLevelJsonKeys(rawText) {
  let i = 0;
  const len = rawText.length;

  function skipWs() {
    while (i < len && /\s/.test(rawText[i])) i++;
  }

  function skipString() {
    const start = i;
    i++; // opening quote
    while (i < len) {
      const ch = rawText[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') {
        i++;
        return rawText.slice(start, i);
      }
      i++;
    }
    return null;
  }

  function skipValue() {
    skipWs();
    const ch = rawText[i];
    if (ch === '"') {
      skipString();
      return;
    }
    if (ch === "{" || ch === "[") {
      const open = ch;
      const close = ch === "{" ? "}" : "]";
      let depth = 0;
      while (i < len) {
        const c = rawText[i];
        if (c === '"') {
          skipString();
          continue;
        }
        if (c === open) depth++;
        else if (c === close) {
          depth--;
          if (depth === 0) {
            i++;
            return;
          }
        }
        i++;
      }
      return;
    }
    while (i < len && rawText[i] !== "," && rawText[i] !== "}") i++;
  }

  skipWs();
  if (rawText[i] !== "{") return false;
  i++;
  const keys = new Set();

  while (i < len) {
    skipWs();
    if (rawText[i] === "}") return false;
    if (rawText[i] !== '"') return false;
    const rawKey = skipString();
    if (!rawKey) return false;
    let decodedKey;
    try {
      decodedKey = JSON.parse(rawKey);
    } catch {
      return false;
    }
    if (keys.has(decodedKey)) return true;
    keys.add(decodedKey);
    skipWs();
    if (rawText[i] !== ":") return false;
    i++;
    skipValue();
    skipWs();
    if (rawText[i] === ",") {
      i++;
      continue;
    }
    return false;
  }
  return false;
}

async function parseStrictJsonBody(req, allowedKeys) {
  const contentType = resolveHeader(req, "content-type").toLowerCase();
  if (!/^application\/json\s*(?:;|$)/.test(contentType)) {
    return { ok: false, status: 415, error: "invalid_request", description: "Content-Type must be application/json." };
  }

  let rawBuf;
  try {
    rawBuf = await readRawBody(req);
  } catch (err) {
    if (err?.code === "payload_too_large") {
      return { ok: false, status: 413, error: "payload_too_large", description: "Request body exceeds 4 KB limit." };
    }
    return { ok: false, status: 400, error: "invalid_request", description: "Invalid request body." };
  }

  if (rawBuf.length === 0) {
    return { ok: false, status: 400, error: "invalid_request", description: "Request body is required." };
  }

  const rawText = rawBuf.toString("utf8");
  if (hasDuplicateTopLevelJsonKeys(rawText)) {
    return { ok: false, status: 400, error: "invalid_request", description: "Duplicate request fields are not allowed." };
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, status: 400, error: "invalid_request", description: "Malformed JSON request body." };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, status: 400, error: "invalid_request", description: "Request body must be a JSON object." };
  }

  for (const key of Object.keys(parsed)) {
    if (!allowedKeys.has(key)) {
      return { ok: false, status: 400, error: "invalid_request", description: "Unexpected request field." };
    }
  }

  return { ok: true, data: parsed };
}

async function parseStrictFormBody(req, allowedKeys, { allowEmpty = false } = {}) {
  const contentType = resolveHeader(req, "content-type").toLowerCase();
  if (!contentType && allowEmpty) {
    return { ok: true, data: {} };
  }
  if (!/^application\/x-www-form-urlencoded\s*(?:;|$)/.test(contentType)) {
    return {
      ok: false,
      status: 415,
      error: "invalid_request",
      description: "Content-Type must be application/x-www-form-urlencoded.",
    };
  }

  let rawBuf;
  try {
    rawBuf = await readRawBody(req);
  } catch (err) {
    if (err?.code === "payload_too_large") {
      return { ok: false, status: 413, error: "payload_too_large", description: "Request body exceeds 4 KB limit." };
    }
    return { ok: false, status: 400, error: "invalid_request", description: "Invalid request body." };
  }

  if (rawBuf.length === 0) {
    if (allowEmpty) return { ok: true, data: {} };
    return { ok: false, status: 400, error: "invalid_request", description: "Request body is required." };
  }

  const rawText = rawBuf.toString("utf8");
  const data = Object.create(null);
  const parts = rawText.split("&");

  for (const part of parts) {
    if (!part) {
      return { ok: false, status: 400, error: "invalid_request", description: "Malformed form body." };
    }
    const eqIndex = part.indexOf("=");
    if (eqIndex <= 0) {
      return { ok: false, status: 400, error: "invalid_request", description: "Malformed form parameter." };
    }
    let key;
    let value;
    try {
      key = decodeURIComponent(part.slice(0, eqIndex).replace(/\+/g, " "));
      value = decodeURIComponent(part.slice(eqIndex + 1).replace(/\+/g, " "));
    } catch {
      return { ok: false, status: 400, error: "invalid_request", description: "Malformed form encoding." };
    }
    if (!allowedKeys.has(key)) {
      return { ok: false, status: 400, error: "invalid_request", description: "Unexpected form parameter." };
    }
    if (Object.prototype.hasOwnProperty.call(data, key)) {
      return { ok: false, status: 400, error: "invalid_request", description: "Duplicate form parameter." };
    }
    data[key] = value;
  }

  return { ok: true, data };
}

function projectPublicClientDoc(docData) {
  if (!docData || typeof docData !== "object" || Array.isArray(docData)) return null;
  const projected = {};
  for (const key of ["clientId", "clientType", "enabled", "allowedRedirectPaths", "allowedScopes"]) {
    if (Object.prototype.hasOwnProperty.call(docData, key)) {
      projected[key] = docData[key];
    }
  }
  return projected;
}

function hasForbiddenSecretClientField(docData) {
  if (!docData || typeof docData !== "object") return false;
  return ["clientSecret", "client_secret", "secret"].some((k) =>
    Object.prototype.hasOwnProperty.call(docData, k)
  );
}

function createAgentApiHandler({
  adminAuth,
  db,
  allowedOrigin,
  clock = () => Date.now(),
  logger = defaultLogger(),
  timestampFromDate = (date) => Timestamp.fromDate(date),
} = {}) {
  function nowMs() {
    return clock();
  }

  function tsFromMs(ms) {
    return timestampFromDate(new Date(ms));
  }

  function getAllowedOrigin() {
    const raw = typeof allowedOrigin === "function" ? allowedOrigin() : allowedOrigin;
    return validateConfiguredOrigin(raw);
  }

  function buildAuditDoc({ event, uid = null, clientId = null, scopes = [], reasonCode = null, requestId }) {
    const ms = nowMs();
    return {
      event,
      uid: typeof uid === "string" && SAFE_UID_RE.test(uid) ? uid : null,
      clientId: typeof clientId === "string" && SAFE_CLIENT_ID_RE.test(clientId) ? clientId : null,
      scopes: Array.isArray(scopes) ? [...scopes] : [],
      reasonCode: typeof reasonCode === "string" ? reasonCode : null,
      requestId,
      createdAt: tsFromMs(ms),
      ttlAt: tsFromMs(ms + AUDIT_LOG_CLEANUP_TTL_MS),
    };
  }

  async function writeAuditSafe(payload) {
    try {
      await db.collection(AGENT_AUDIT_LOGS_COLLECTION).add(buildAuditDoc(payload));
    } catch (err) {
      logger.warn("agent_audit_write_failed", {
        event: payload.event,
        requestId: payload.requestId,
        detail: redactSensitiveText(err?.message),
      });
    }
  }

  async function consumeRateLimit(bucketName, subjectHash, requestId) {
    const rule = RATE_LIMITS[bucketName];
    const currentMs = nowMs();
    const windowId = Math.floor(currentMs / rule.windowMs);
    const windowStartMs = windowId * rule.windowMs;
    const retryAfterSec = Math.max(1, Math.ceil((windowStartMs + rule.windowMs - currentMs) / 1000));
    const bucketHash = sha256Hex(`${bucketName}:${subjectHash}:${windowId}`);
    const ref = db.collection(OAUTH_RATE_LIMITS_COLLECTION).doc(bucketHash);

    const result = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const currentCount = snap.exists ? Number(snap.data()?.count || 0) : 0;
      if (currentCount >= rule.max) {
        return { allowed: false, retryAfterSec };
      }
      tx.set(ref, {
        count: currentCount + 1,
        windowStart: tsFromMs(windowStartMs),
        ttlAt: tsFromMs(windowStartMs + rule.windowMs * 2),
      });
      return { allowed: true, retryAfterSec: 0 };
    });

    if (!result.allowed) {
      await writeAuditSafe({
        event: "rate_limit_exceeded",
        reasonCode: bucketName,
        requestId,
      });
    }
    return result;
  }

  async function loadAndValidateClient(clientId, tx = null) {
    if (typeof clientId !== "string" || !SAFE_CLIENT_ID_RE.test(clientId)) {
      return { valid: false, client: null, reason: "invalid_client_id" };
    }
    const ref = db.collection(OAUTH_CLIENTS_COLLECTION).doc(clientId);
    const snap = tx ? await tx.get(ref) : await ref.get();
    if (!snap.exists) {
      return { valid: false, client: null, reason: "client_not_found" };
    }
    const raw = snap.data();
    if (hasForbiddenSecretClientField(raw)) {
      return { valid: false, client: null, reason: "disallowed_client_field" };
    }
    const projected = projectPublicClientDoc(raw);
    const check = validatePublicClientConfig(projected);
    if (!check.valid || check.client.clientId !== clientId) {
      return { valid: false, client: null, reason: check.reason || "client_id_mismatch" };
    }
    return { valid: true, client: check.client, reason: null };
  }

  function rejectBrowserOriginOnNonBrowserRoute(req, res) {
    const origin = resolveHeader(req, "origin").trim();
    if (origin) {
      sendJson(res, 403, {
        error: "invalid_origin",
        error_description: "Browser origins are not allowed on this endpoint.",
      });
      return true;
    }
    return false;
  }

  async function handleApprove(req, res, requestId) {
    const configuredOrigin = getAllowedOrigin();
    if (!configuredOrigin) {
      sendJson(res, 503, {
        error: "server_configuration_error",
        error_description: "Authorization origin is not configured.",
      });
      return;
    }

    const reqOrigin = resolveHeader(req, "origin").trim();
    if (req.method === "OPTIONS") {
      if (!reqOrigin || reqOrigin !== configuredOrigin) {
        sendJson(res, 403, {
          error: "invalid_origin",
          error_description: "Origin is not allowed.",
        });
        return;
      }
      setBaseSecurityHeaders(res);
      res.setHeader("Access-Control-Allow-Origin", configuredOrigin);
      res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
      res.setHeader("Access-Control-Max-Age", "300");
      res.status(204).end();
      return;
    }

    if (!reqOrigin || reqOrigin !== configuredOrigin) {
      sendJson(res, 403, {
        error: "invalid_origin",
        error_description: "Origin is not allowed.",
      });
      return;
    }

    const corsHeaders = {
      "Access-Control-Allow-Origin": configuredOrigin,
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
    };

    if (req.method !== "POST") {
      sendJson(res, 405, { error: "method_not_allowed", error_description: "Method not allowed." }, corsHeaders);
      return;
    }

    if (hasQueryParams(req)) {
      sendJson(res, 400, { error: "invalid_request", error_description: "Query parameters are not allowed." }, corsHeaders);
      return;
    }

    const parsedBody = await parseStrictJsonBody(req, APPROVE_BODY_KEYS);
    if (!parsedBody.ok) {
      sendJson(
        res,
        parsedBody.status,
        { error: parsedBody.error, error_description: parsedBody.description },
        corsHeaders
      );
      return;
    }

    const body = parsedBody.data;
    const {
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: responseType,
      scope,
      state,
      code_challenge: codeChallenge,
      code_challenge_method: codeChallengeMethod,
      decision,
    } = body;

    if (decision !== "approve" && decision !== "deny") {
      sendJson(res, 400, { error: "invalid_request", error_description: "Invalid decision." }, corsHeaders);
      return;
    }
    if (responseType !== "code") {
      sendJson(res, 400, { error: "invalid_request", error_description: "Unsupported response_type." }, corsHeaders);
      return;
    }
    if (codeChallengeMethod !== PKCE_CHALLENGE_METHOD) {
      sendJson(res, 400, { error: "invalid_request", error_description: "PKCE S256 is required." }, corsHeaders);
      return;
    }
    if (!validateCodeChallenge(codeChallenge)) {
      sendJson(res, 400, { error: "invalid_request", error_description: "Invalid PKCE code_challenge." }, corsHeaders);
      return;
    }
    if (!validateState(state)) {
      sendJson(res, 400, { error: "invalid_request", error_description: "Invalid state parameter." }, corsHeaders);
      return;
    }

    const redirectCheck = validateLoopbackRedirectUri(redirectUri);
    if (!redirectCheck.valid) {
      sendJson(res, 403, { error: "invalid_redirect_uri", error_description: "Redirect URI is not allowed." }, corsHeaders);
      return;
    }

    let clientCheck;
    try {
      clientCheck = await loadAndValidateClient(clientId);
    } catch (err) {
      logger.error("oauth_client_lookup_failed", {
        requestId,
        detail: redactSensitiveText(err?.message),
      });
      sendJson(res, 503, { error: "service_unavailable", error_description: "Request could not be processed." }, corsHeaders);
      return;
    }

    if (!clientCheck.valid) {
      sendJson(res, 403, { error: "invalid_client", error_description: "Client is invalid or disabled." }, corsHeaders);
      return;
    }

    const scopeCheck = validateRequestedScopes(scope, clientCheck.client.allowedScopes);
    if (!scopeCheck.valid) {
      sendJson(res, 400, { error: "invalid_scope", error_description: "Requested scope is not allowed." }, corsHeaders);
      return;
    }

    // Denial path: never requires email verification or recent auth; never issues code/token.
    if (decision === "deny") {
      try {
        const ipHash = getTrustedIpHash(req);
        const rl = await consumeRateLimit("approveDenyIp", ipHash, requestId);
        if (!rl.allowed) {
          sendJson(
            res,
            429,
            { error: "rate_limit_exceeded", error_description: "Too many requests." },
            { ...corsHeaders, "Retry-After": String(rl.retryAfterSec) }
          );
          return;
        }
      } catch (err) {
        logger.error("oauth_rate_limit_failed", {
          requestId,
          detail: redactSensitiveText(err?.message),
        });
        sendJson(res, 503, { error: "service_unavailable", error_description: "Request could not be processed." }, corsHeaders);
        return;
      }

      const denyUrl = new URL(redirectCheck.redirectUri);
      denyUrl.searchParams.set("error", "access_denied");
      denyUrl.searchParams.set("state", state);

      await writeAuditSafe({
        event: "oauth_approval_denied",
        clientId: clientCheck.client.clientId,
        scopes: scopeCheck.scopes,
        reasonCode: "user_denied",
        requestId,
      });

      sendJson(res, 200, { redirectUrl: denyUrl.toString() }, corsHeaders);
      return;
    }

    // Approval path: require verified, recent Firebase ID token.
    const bearer = extractBearerToken(req);
    if (!bearer.present || bearer.malformed || !bearer.token) {
      sendJson(res, 401, { error: "unauthenticated", error_description: "Firebase authentication is required." }, corsHeaders);
      return;
    }

    let decoded;
    try {
      decoded = await adminAuth.verifyIdToken(bearer.token, true);
    } catch {
      sendJson(res, 401, { error: "unauthenticated", error_description: "Invalid or revoked Firebase session." }, corsHeaders);
      return;
    }

    const uid = typeof decoded?.uid === "string" ? decoded.uid.trim() : "";
    if (!uid || !SAFE_UID_RE.test(uid)) {
      sendJson(res, 401, { error: "unauthenticated", error_description: "Invalid Firebase identity." }, corsHeaders);
      return;
    }

    if (decoded.email_verified !== true) {
      sendJson(
        res,
        403,
        { error: "email_not_verified", error_description: "Email verification is required before authorizing an agent." },
        corsHeaders
      );
      return;
    }

    const nowSeconds = Math.floor(nowMs() / 1000);
    const authTime = decoded.auth_time;
    if (!Number.isInteger(authTime) || authTime <= 0 || authTime > nowSeconds + MAX_FUTURE_AUTH_SKEW_SECONDS) {
      sendJson(
        res,
        401,
        { error: "invalid_auth_time", error_description: "Authentication timestamp is invalid." },
        corsHeaders
      );
      return;
    }
    if (nowSeconds - authTime > RECENT_AUTH_WINDOW_SECONDS) {
      sendJson(
        res,
        401,
        { error: "recent_login_required", error_description: "Please sign in again to approve this request." },
        corsHeaders
      );
      return;
    }

    try {
      const rl = await consumeRateLimit("approve", sha256Hex(`${uid}:${clientCheck.client.clientId}`), requestId);
      if (!rl.allowed) {
        sendJson(
          res,
          429,
          { error: "rate_limit_exceeded", error_description: "Too many authorization requests." },
          { ...corsHeaders, "Retry-After": String(rl.retryAfterSec) }
        );
        return;
      }
    } catch (err) {
      logger.error("oauth_rate_limit_failed", {
        requestId,
        detail: redactSensitiveText(err?.message),
      });
      sendJson(res, 503, { error: "service_unavailable", error_description: "Request could not be processed." }, corsHeaders);
      return;
    }

    const rawCode = generateAuthorizationCode();
    const codeHash = sha256Hex(rawCode);
    const currentMs = nowMs();
    const codeRef = db.collection(OAUTH_AUTH_CODES_COLLECTION).doc(codeHash);
    const auditRef = db.collection(AGENT_AUDIT_LOGS_COLLECTION).doc();

    try {
      await db.runTransaction(async (tx) => {
        tx.set(codeRef, {
          uid,
          clientId: clientCheck.client.clientId,
          redirectUri: redirectCheck.redirectUri,
          codeChallenge,
          codeChallengeMethod: PKCE_CHALLENGE_METHOD,
          scopes: [...scopeCheck.scopes],
          used: false,
          createdAt: tsFromMs(currentMs),
          expiresAt: tsFromMs(currentMs + AUTH_CODE_TTL_MS),
          ttlAt: tsFromMs(currentMs + AUTH_CODE_CLEANUP_TTL_MS),
        });
        tx.set(
          auditRef,
          buildAuditDoc({
            event: "oauth_approval_succeeded",
            uid,
            clientId: clientCheck.client.clientId,
            scopes: scopeCheck.scopes,
            requestId,
          })
        );
      });
    } catch (err) {
      logger.error("oauth_code_issue_failed", {
        requestId,
        detail: redactSensitiveText(err?.message, [rawCode]),
      });
      sendJson(res, 500, { error: "server_error", error_description: "Could not issue authorization code." }, corsHeaders);
      return;
    }

    const approveUrl = new URL(redirectCheck.redirectUri);
    approveUrl.searchParams.set("code", rawCode);
    approveUrl.searchParams.set("state", state);

    sendJson(res, 200, { redirectUrl: approveUrl.toString() }, corsHeaders);
  }

  async function handleToken(req, res, requestId) {
    if (rejectBrowserOriginOnNonBrowserRoute(req, res)) return;

    if (req.method !== "POST") {
      sendJson(res, 405, { error: "method_not_allowed", error_description: "Method not allowed." });
      return;
    }

    if (hasQueryParams(req)) {
      sendJson(res, 400, { error: "invalid_request", error_description: "Query parameters are not allowed." });
      return;
    }

    const parsedForm = await parseStrictFormBody(req, TOKEN_BODY_KEYS);
    if (!parsedForm.ok) {
      sendJson(res, parsedForm.status, {
        error: parsedForm.error,
        error_description: parsedForm.description,
      });
      return;
    }

    const {
      grant_type: grantType,
      code,
      code_verifier: codeVerifier,
      redirect_uri: redirectUri,
      client_id: clientId,
    } = parsedForm.data;

    try {
      const ipHash = getTrustedIpHash(req);
      const clientKey = typeof clientId === "string" && SAFE_CLIENT_ID_RE.test(clientId) ? clientId : "invalid";
      const rl = await consumeRateLimit("tokenClientIp", sha256Hex(`${clientKey}:${ipHash}`), requestId);
      if (!rl.allowed) {
        sendJson(
          res,
          429,
          { error: "rate_limit_exceeded", error_description: "Too many token requests." },
          { "Retry-After": String(rl.retryAfterSec) }
        );
        return;
      }
    } catch (err) {
      logger.error("oauth_rate_limit_failed", {
        requestId,
        detail: redactSensitiveText(err?.message),
      });
      sendJson(res, 503, { error: "service_unavailable", error_description: "Request could not be processed." });
      return;
    }

    if (grantType !== "authorization_code") {
      sendJson(res, 400, {
        error: "unsupported_grant_type",
        error_description: "Unsupported grant_type.",
      });
      return;
    }

    if (
      !validateAuthorizationCode(code) ||
      !validateCodeVerifier(codeVerifier) ||
      !validateLoopbackRedirectUri(redirectUri).valid ||
      typeof clientId !== "string" ||
      !SAFE_CLIENT_ID_RE.test(clientId)
    ) {
      await writeAuditSafe({
        event: "oauth_code_exchange_failed",
        clientId: typeof clientId === "string" && SAFE_CLIENT_ID_RE.test(clientId) ? clientId : null,
        reasonCode: "invalid_format",
        requestId,
      });
      sendJson(res, 400, {
        error: "invalid_grant",
        error_description: "Authorization code is invalid or expired.",
      });
      return;
    }

    const codeHash = sha256Hex(code);

    try {
      const codeRl = await consumeRateLimit("tokenCode", codeHash, requestId);
      if (!codeRl.allowed) {
        sendJson(
          res,
          429,
          { error: "rate_limit_exceeded", error_description: "Too many token exchange attempts." },
          { "Retry-After": String(codeRl.retryAfterSec) }
        );
        return;
      }
    } catch (err) {
      logger.error("oauth_rate_limit_failed", {
        requestId,
        detail: redactSensitiveText(err?.message),
      });
      sendJson(res, 503, { error: "service_unavailable", error_description: "Request could not be processed." });
      return;
    }

    const codeRef = db.collection(OAUTH_AUTH_CODES_COLLECTION).doc(codeHash);
    let txResult;

    try {
      txResult = await db.runTransaction(async (tx) => {
        const snap = await tx.get(codeRef);
        if (!snap.exists) {
          return { ok: false, reasonCode: "code_not_found", clientId };
        }

        const data = snap.data() || {};
        const currentMs = nowMs();

        if (data.used === true) {
          return { ok: false, reasonCode: "code_already_used", uid: data.uid, clientId: data.clientId };
        }
        const expiresMs = typeof data.expiresAt?.toMillis === "function" ? data.expiresAt.toMillis() : 0;
        if (expiresMs <= currentMs) {
          return { ok: false, reasonCode: "code_expired", uid: data.uid, clientId: data.clientId };
        }
        if (data.clientId !== clientId) {
          return { ok: false, reasonCode: "client_mismatch", uid: data.uid, clientId };
        }
        if (data.redirectUri !== redirectUri) {
          return { ok: false, reasonCode: "redirect_mismatch", uid: data.uid, clientId };
        }

        // Critical PKCE rule: incorrect verifier MUST NOT consume the authorization code.
        if (!verifyCodeChallenge(codeVerifier, data.codeChallenge, data.codeChallengeMethod)) {
          return { ok: false, reasonCode: "pkce_mismatch", uid: data.uid, clientId: data.clientId };
        }

        const clientCheck = await loadAndValidateClient(clientId, tx);
        if (!clientCheck.valid) {
          return { ok: false, reasonCode: "client_disabled_or_invalid", uid: data.uid, clientId };
        }
        const scopeCheck = validateRequestedScopes(data.scopes, clientCheck.client.allowedScopes);
        if (!scopeCheck.valid) {
          return { ok: false, reasonCode: "scope_no_longer_allowed", uid: data.uid, clientId };
        }

        let userRecord;
        try {
          userRecord = await adminAuth.getUser(data.uid);
        } catch {
          return { ok: false, reasonCode: "user_not_found", uid: data.uid, clientId };
        }
        if (!userRecord || userRecord.disabled === true || userRecord.emailVerified !== true) {
          return { ok: false, reasonCode: "user_ineligible", uid: data.uid, clientId };
        }

        const rawToken = generateAccessToken();
        const tokenHash = sha256Hex(rawToken);
        const tokenRef = db.collection(AGENT_ACCESS_TOKENS_COLLECTION).doc(tokenHash);
        const auditRef = db.collection(AGENT_AUDIT_LOGS_COLLECTION).doc();

        tx.update(codeRef, {
          used: true,
          usedAt: tsFromMs(currentMs),
        });
        tx.set(tokenRef, {
          uid: data.uid,
          clientId: clientCheck.client.clientId,
          scopes: [...scopeCheck.scopes],
          revoked: false,
          createdAt: tsFromMs(currentMs),
          expiresAt: tsFromMs(currentMs + ACCESS_TOKEN_TTL_MS),
          ttlAt: tsFromMs(currentMs + ACCESS_TOKEN_CLEANUP_TTL_MS),
        });
        tx.set(
          auditRef,
          buildAuditDoc({
            event: "oauth_token_issued",
            uid: data.uid,
            clientId: clientCheck.client.clientId,
            scopes: scopeCheck.scopes,
            requestId,
          })
        );

        return {
          ok: true,
          rawToken,
          scopeString: scopeCheck.scopeString,
        };
      });
    } catch (err) {
      logger.error("oauth_token_exchange_error", {
        requestId,
        detail: redactSensitiveText(err?.message, [code, codeVerifier]),
      });
      sendJson(res, 500, { error: "server_error", error_description: "Token exchange failed." });
      return;
    }

    if (!txResult.ok) {
      await writeAuditSafe({
        event: "oauth_code_exchange_failed",
        uid: txResult.uid || null,
        clientId: txResult.clientId || clientId,
        reasonCode: txResult.reasonCode,
        requestId,
      });
      sendJson(res, 400, {
        error: "invalid_grant",
        error_description: "Authorization code is invalid or expired.",
      });
      return;
    }

    sendJson(res, 200, {
      access_token: txResult.rawToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      scope: txResult.scopeString,
    });
  }

  async function handleRevoke(req, res, requestId) {
    if (rejectBrowserOriginOnNonBrowserRoute(req, res)) return;

    if (req.method !== "POST") {
      sendJson(res, 405, { error: "method_not_allowed", error_description: "Method not allowed." });
      return;
    }

    if (hasQueryParams(req)) {
      sendJson(res, 400, { error: "invalid_request", error_description: "Query parameters are not allowed." });
      return;
    }

    try {
      const ipHash = getTrustedIpHash(req);
      const rl = await consumeRateLimit("revokeIp", ipHash, requestId);
      if (!rl.allowed) {
        sendJson(
          res,
          429,
          { error: "rate_limit_exceeded", error_description: "Too many revocation requests." },
          { "Retry-After": String(rl.retryAfterSec) }
        );
        return;
      }
    } catch (err) {
      logger.error("oauth_rate_limit_failed", {
        requestId,
        detail: redactSensitiveText(err?.message),
      });
      sendJson(res, 503, { error: "service_unavailable", error_description: "Request could not be processed." });
      return;
    }

    const bearer = extractBearerToken(req);
    if (bearer.malformed) {
      sendJson(res, 400, { error: "invalid_request", error_description: "Invalid Authorization header." });
      return;
    }

    const parsedForm = await parseStrictFormBody(req, REVOKE_BODY_KEYS, { allowEmpty: bearer.present });
    if (!parsedForm.ok) {
      sendJson(res, parsedForm.status, {
        error: parsedForm.error,
        error_description: parsedForm.description,
      });
      return;
    }

    const bodyToken = parsedForm.data.token;
    if (bearer.present && bodyToken && bearer.token !== bodyToken) {
      sendJson(res, 400, { error: "invalid_request", error_description: "Conflicting token inputs." });
      return;
    }

    const token = bearer.present ? bearer.token : bodyToken;
    if (!token) {
      sendJson(res, 400, { error: "invalid_request", error_description: "Token is required." });
      return;
    }
    if (!validateAccessToken(token)) {
      sendJson(res, 400, { error: "invalid_request", error_description: "Invalid token format." });
      return;
    }

    const tokenHash = sha256Hex(token);
    const tokenRef = db.collection(AGENT_ACCESS_TOKENS_COLLECTION).doc(tokenHash);
    let auditMeta = { uid: null, clientId: null, scopes: [], reasonCode: "unknown_or_already_revoked" };

    try {
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(tokenRef);
        if (!snap.exists) return;
        const data = snap.data() || {};
        auditMeta = {
          uid: data.uid || null,
          clientId: data.clientId || null,
          scopes: Array.isArray(data.scopes) ? data.scopes : [],
          reasonCode: data.revoked === true ? "already_revoked" : "revoked",
        };
        if (data.revoked !== true) {
          tx.update(tokenRef, {
            revoked: true,
            revokedAt: tsFromMs(nowMs()),
            revokedBy: "token",
          });
        }
      });
    } catch (err) {
      logger.error("oauth_revoke_error", {
        requestId,
        detail: redactSensitiveText(err?.message, [token]),
      });
      sendJson(res, 500, { error: "server_error", error_description: "Revocation failed." });
      return;
    }

    await writeAuditSafe({
      event: "oauth_token_revoked",
      ...auditMeta,
      requestId,
    });

    sendJson(res, 200, { revoked: true });
  }

  async function authenticateAgentRequest(req, res, requestId) {
    const bearer = extractBearerToken(req);
    if (!bearer.present || bearer.malformed || !validateAccessToken(bearer.token)) {
      sendJson(
        res,
        401,
        { error: "invalid_token", error_description: "Valid Bearer access token required." },
        { "WWW-Authenticate": "Bearer" }
      );
      return null;
    }

    const tokenHash = sha256Hex(bearer.token);

    try {
      const rl = await consumeRateLimit("meToken", tokenHash, requestId);
      if (!rl.allowed) {
        sendJson(
          res,
          429,
          { error: "rate_limit_exceeded", error_description: "Too many requests." },
          { "Retry-After": String(rl.retryAfterSec) }
        );
        return null;
      }
    } catch (err) {
      logger.error("oauth_rate_limit_failed", {
        requestId,
        detail: redactSensitiveText(err?.message),
      });
      sendJson(res, 503, { error: "service_unavailable", error_description: "Request could not be processed." });
      return null;
    }

    let tokenSnap;
    try {
      tokenSnap = await db.collection(AGENT_ACCESS_TOKENS_COLLECTION).doc(tokenHash).get();
    } catch (err) {
      logger.error("agent_token_lookup_failed", {
        requestId,
        detail: redactSensitiveText(err?.message, [bearer.token]),
      });
      sendJson(res, 503, { error: "service_unavailable", error_description: "Authentication service unavailable." });
      return null;
    }

    if (!tokenSnap.exists) {
      sendJson(
        res,
        401,
        { error: "invalid_token", error_description: "Access token is invalid or expired." },
        { "WWW-Authenticate": "Bearer" }
      );
      return null;
    }

    const tokenData = tokenSnap.data() || {};
    const expiresMs = typeof tokenData.expiresAt?.toMillis === "function" ? tokenData.expiresAt.toMillis() : 0;
    if (tokenData.revoked === true || expiresMs <= nowMs()) {
      sendJson(
        res,
        401,
        { error: "invalid_token", error_description: "Access token is invalid or expired." },
        { "WWW-Authenticate": "Bearer" }
      );
      return null;
    }

    let clientCheck;
    try {
      clientCheck = await loadAndValidateClient(tokenData.clientId);
    } catch (err) {
      logger.error("oauth_client_lookup_failed", {
        requestId,
        detail: redactSensitiveText(err?.message),
      });
      sendJson(res, 503, { error: "service_unavailable", error_description: "Authentication service unavailable." });
      return null;
    }
    if (!clientCheck.valid) {
      sendJson(
        res,
        401,
        { error: "invalid_token", error_description: "Client is no longer enabled." },
        { "WWW-Authenticate": "Bearer" }
      );
      return null;
    }

    const uid = typeof tokenData.uid === "string" ? tokenData.uid.trim() : "";
    if (!uid || !SAFE_UID_RE.test(uid)) {
      sendJson(
        res,
        401,
        { error: "invalid_token", error_description: "Access token is invalid." },
        { "WWW-Authenticate": "Bearer" }
      );
      return null;
    }

    let userRecord;
    try {
      userRecord = await adminAuth.getUser(uid);
    } catch (err) {
      if (err?.code === "auth/user-not-found") {
        sendJson(
          res,
          401,
          { error: "invalid_token", error_description: "Account is no longer active." },
          { "WWW-Authenticate": "Bearer" }
        );
        return null;
      }
      logger.error("agent_user_lookup_failed", {
        requestId,
        detail: redactSensitiveText(err?.message),
      });
      sendJson(res, 503, { error: "service_unavailable", error_description: "Authentication service unavailable." });
      return null;
    }

    if (!userRecord || userRecord.disabled === true || userRecord.emailVerified !== true) {
      sendJson(
        res,
        401,
        { error: "invalid_token", error_description: "Account is no longer eligible." },
        { "WWW-Authenticate": "Bearer" }
      );
      return null;
    }

    const agentAuth = Object.freeze({
      uid: userRecord.uid,
      clientId: clientCheck.client.clientId,
      scopes: Object.freeze(Array.isArray(tokenData.scopes) ? [...tokenData.scopes] : []),
      tokenHash,
      tokenExpiresAt: new Date(expiresMs).toISOString(),
    });
    req.agentAuth = agentAuth;

    return {
      ...agentAuth,
      userRecord,
    };
  }

  function requireScope(req, res, requiredScope) {
    if (!req.agentAuth?.scopes?.includes(requiredScope)) {
      sendJson(res, 403, {
        error: "insufficient_scope",
        error_description: "Access token does not include the required scope.",
      });
      return false;
    }
    return true;
  }

  async function handleMe(req, res, requestId) {
    if (rejectBrowserOriginOnNonBrowserRoute(req, res)) return;

    if (req.method !== "GET") {
      sendJson(res, 405, { error: "method_not_allowed", error_description: "Method not allowed." });
      return;
    }

    if (hasQueryParams(req)) {
      sendJson(res, 400, { error: "invalid_request", error_description: "Query parameters are not allowed." });
      return;
    }

    const auth = await authenticateAgentRequest(req, res, requestId);
    if (!auth) return;

    await writeAuditSafe({
      event: "agent_me_read",
      uid: auth.uid,
      clientId: auth.clientId,
      scopes: auth.scopes,
      requestId,
    });

    sendJson(res, 200, {
      uid: auth.uid,
      displayName: auth.userRecord.displayName || null,
      email: auth.userRecord.email || null,
      scopes: [...auth.scopes],
      tokenExpiresAt: auth.tokenExpiresAt,
    });
  }

  async function handleListEvents(req, res, requestId) {
    if (rejectBrowserOriginOnNonBrowserRoute(req, res)) return;

    if (req.method !== "GET") {
      sendJson(res, 405, { error: "method_not_allowed", error_description: "Method not allowed." });
      return;
    }

    const queryCheck = parseStrictQueryParams(req, EVENT_LIST_QUERY_KEYS);
    if (!queryCheck.ok) {
      sendJson(res, 400, { error: "invalid_request", error_description: queryCheck.description });
      return;
    }

    const limitCheck = parsePaginationLimit(queryCheck.data.limit);
    if (!limitCheck.ok) {
      sendJson(res, 400, { error: "invalid_request", error_description: limitCheck.description });
      return;
    }

    const auth = await authenticateAgentRequest(req, res, requestId);
    if (!auth) return;
    if (!requireScope(req, res, "events:read")) return;

    const routeKey = "/agent/v1/events";
    const filtersHash = sha256Hex("events");
    const cursorCheck = decodeAndValidateCursor(queryCheck.data.cursor, {
      uid: auth.uid,
      route: routeKey,
      filtersHash,
    });
    if (!cursorCheck.ok) {
      sendJson(res, 400, { error: "invalid_cursor", error_description: cursorCheck.description });
      return;
    }

    let snapshot;
    try {
      let queryRef = db
        .collection(EVENTS_COLLECTION)
        .where("userId", "==", auth.uid)
        .orderBy(FieldPath.documentId());
      if (cursorCheck.lastId) {
        queryRef = queryRef.startAfter(cursorCheck.lastId);
      }
      snapshot = await queryRef.limit(limitCheck.limit + 1).get();
    } catch (err) {
      logger.error("agent_events_list_failed", {
        requestId,
        detail: redactSensitiveText(err?.message),
      });
      sendJson(res, 500, { error: "server_error", error_description: "Could not load events." });
      return;
    }

    const hasMore = snapshot.docs.length > limitCheck.limit;
    const pageDocs = hasMore ? snapshot.docs.slice(0, limitCheck.limit) : snapshot.docs;
    const data = [];
    for (const docSnap of pageDocs) {
      const raw = docSnap.data() || {};
      if (raw.userId !== auth.uid) continue;
      data.push(serializeEvent(docSnap.id, raw));
    }

    const nextCursor =
      hasMore && pageDocs.length > 0
        ? encodeCursor({
            uid: auth.uid,
            route: routeKey,
            filtersHash,
            lastId: pageDocs[pageDocs.length - 1].id,
          })
        : null;

    await writeAuditSafe({
      event: "agent_events_list",
      uid: auth.uid,
      clientId: auth.clientId,
      scopes: auth.scopes,
      requestId,
    });

    sendJson(res, 200, {
      data,
      pagination: {
        limit: limitCheck.limit,
        nextCursor,
        hasMore,
      },
    });
  }

  async function handleGetEvent(req, res, requestId, rawEventId) {
    if (rejectBrowserOriginOnNonBrowserRoute(req, res)) return;

    if (req.method !== "GET") {
      sendJson(res, 405, { error: "method_not_allowed", error_description: "Method not allowed." });
      return;
    }

    if (hasQueryParams(req)) {
      sendJson(res, 400, { error: "invalid_request", error_description: "Query parameters are not allowed." });
      return;
    }

    const eventId = decodeSafeDocIdParam(rawEventId);
    if (!eventId) {
      sendJson(res, 400, { error: "invalid_request", error_description: "Invalid event identifier." });
      return;
    }

    const auth = await authenticateAgentRequest(req, res, requestId);
    if (!auth) return;
    if (!requireScope(req, res, "events:read")) return;

    let docSnap;
    try {
      docSnap = await db.collection(EVENTS_COLLECTION).doc(eventId).get();
    } catch (err) {
      logger.error("agent_event_read_failed", {
        requestId,
        detail: redactSensitiveText(err?.message),
      });
      sendJson(res, 500, { error: "server_error", error_description: "Could not load event." });
      return;
    }

    if (!docSnap.exists) {
      sendJson(res, 404, { error: "not_found", error_description: "Event not found." });
      return;
    }

    const raw = docSnap.data() || {};
    if (raw.userId !== auth.uid) {
      // Uniform 404 prevents foreign event ID enumeration.
      sendJson(res, 404, { error: "not_found", error_description: "Event not found." });
      return;
    }

    await writeAuditSafe({
      event: "agent_event_read",
      uid: auth.uid,
      clientId: auth.clientId,
      scopes: auth.scopes,
      requestId,
    });

    sendJson(res, 200, {
      data: serializeEvent(docSnap.id, raw),
    });
  }

  async function handleListReminders(req, res, requestId) {
    if (rejectBrowserOriginOnNonBrowserRoute(req, res)) return;

    if (req.method !== "GET") {
      sendJson(res, 405, { error: "method_not_allowed", error_description: "Method not allowed." });
      return;
    }

    const queryCheck = parseStrictQueryParams(req, REMINDER_LIST_QUERY_KEYS);
    if (!queryCheck.ok) {
      sendJson(res, 400, { error: "invalid_request", error_description: queryCheck.description });
      return;
    }

    const limitCheck = parsePaginationLimit(queryCheck.data.limit);
    if (!limitCheck.ok) {
      sendJson(res, 400, { error: "invalid_request", error_description: limitCheck.description });
      return;
    }

    const { whatsappStatus, voiceCallStatus } = queryCheck.data;
    if (whatsappStatus !== undefined && !ALLOWED_WHATSAPP_STATUS_FILTERS.has(whatsappStatus)) {
      sendJson(res, 400, { error: "invalid_request", error_description: "Unsupported whatsappStatus filter." });
      return;
    }
    if (voiceCallStatus !== undefined && !ALLOWED_VOICE_CALL_STATUS_FILTERS.has(voiceCallStatus)) {
      sendJson(res, 400, { error: "invalid_request", error_description: "Unsupported voiceCallStatus filter." });
      return;
    }

    const auth = await authenticateAgentRequest(req, res, requestId);
    if (!auth) return;
    if (!requireScope(req, res, "reminders:read")) return;

    const routeKey = "/agent/v1/reminders";
    const filtersHash = sha256Hex(
      `wa=${whatsappStatus || ""}&vc=${voiceCallStatus || ""}`
    );
    const cursorCheck = decodeAndValidateCursor(queryCheck.data.cursor, {
      uid: auth.uid,
      route: routeKey,
      filtersHash,
    });
    if (!cursorCheck.ok) {
      sendJson(res, 400, { error: "invalid_cursor", error_description: cursorCheck.description });
      return;
    }

    let snapshot;
    try {
      let queryRef = db.collection(REMINDERS_COLLECTION).where("userId", "==", auth.uid);
      if (whatsappStatus !== undefined) {
        queryRef = queryRef.where("whatsappStatus", "==", whatsappStatus);
      }
      if (voiceCallStatus !== undefined) {
        queryRef = queryRef.where("voiceCallStatus", "==", voiceCallStatus);
      }
      queryRef = queryRef.orderBy(FieldPath.documentId());
      if (cursorCheck.lastId) {
        queryRef = queryRef.startAfter(cursorCheck.lastId);
      }
      snapshot = await queryRef.limit(limitCheck.limit + 1).get();
    } catch (err) {
      logger.error("agent_reminders_list_failed", {
        requestId,
        detail: redactSensitiveText(err?.message),
      });
      sendJson(res, 500, { error: "server_error", error_description: "Could not load reminders." });
      return;
    }

    const hasMore = snapshot.docs.length > limitCheck.limit;
    const pageDocs = hasMore ? snapshot.docs.slice(0, limitCheck.limit) : snapshot.docs;
    const data = [];
    for (const docSnap of pageDocs) {
      const raw = docSnap.data() || {};
      if (raw.userId !== auth.uid) continue;
      data.push(serializeReminder(docSnap.id, raw));
    }

    const nextCursor =
      hasMore && pageDocs.length > 0
        ? encodeCursor({
            uid: auth.uid,
            route: routeKey,
            filtersHash,
            lastId: pageDocs[pageDocs.length - 1].id,
          })
        : null;

    await writeAuditSafe({
      event: "agent_reminders_list",
      uid: auth.uid,
      clientId: auth.clientId,
      scopes: auth.scopes,
      requestId,
    });

    sendJson(res, 200, {
      data,
      pagination: {
        limit: limitCheck.limit,
        nextCursor,
        hasMore,
      },
    });
  }

  async function handleListEventReminders(req, res, requestId, rawEventId) {
    if (rejectBrowserOriginOnNonBrowserRoute(req, res)) return;

    if (req.method !== "GET") {
      sendJson(res, 405, { error: "method_not_allowed", error_description: "Method not allowed." });
      return;
    }

    const eventId = decodeSafeDocIdParam(rawEventId);
    if (!eventId) {
      sendJson(res, 400, { error: "invalid_request", error_description: "Invalid event identifier." });
      return;
    }

    const queryCheck = parseStrictQueryParams(req, EVENT_LIST_QUERY_KEYS);
    if (!queryCheck.ok) {
      sendJson(res, 400, { error: "invalid_request", error_description: queryCheck.description });
      return;
    }

    const limitCheck = parsePaginationLimit(queryCheck.data.limit);
    if (!limitCheck.ok) {
      sendJson(res, 400, { error: "invalid_request", error_description: limitCheck.description });
      return;
    }

    const auth = await authenticateAgentRequest(req, res, requestId);
    if (!auth) return;
    if (!requireScope(req, res, "reminders:read")) return;

    const routeKey = `/agent/v1/events/${eventId}/reminders`;
    const filtersHash = sha256Hex(`eventId=${eventId}`);
    const cursorCheck = decodeAndValidateCursor(queryCheck.data.cursor, {
      uid: auth.uid,
      route: routeKey,
      filtersHash,
    });
    if (!cursorCheck.ok) {
      sendJson(res, 400, { error: "invalid_cursor", error_description: cursorCheck.description });
      return;
    }

    let eventSnap;
    try {
      eventSnap = await db.collection(EVENTS_COLLECTION).doc(eventId).get();
    } catch (err) {
      logger.error("agent_event_reminders_event_lookup_failed", {
        requestId,
        detail: redactSensitiveText(err?.message),
      });
      sendJson(res, 500, { error: "server_error", error_description: "Could not load reminders." });
      return;
    }

    if (!eventSnap.exists || eventSnap.data()?.userId !== auth.uid) {
      sendJson(res, 404, { error: "not_found", error_description: "Event not found." });
      return;
    }

    let snapshot;
    try {
      let queryRef = db
        .collection(REMINDERS_COLLECTION)
        .where("userId", "==", auth.uid)
        .where("eventId", "==", eventId)
        .orderBy(FieldPath.documentId());
      if (cursorCheck.lastId) {
        queryRef = queryRef.startAfter(cursorCheck.lastId);
      }
      snapshot = await queryRef.limit(limitCheck.limit + 1).get();
    } catch (err) {
      logger.error("agent_event_reminders_list_failed", {
        requestId,
        detail: redactSensitiveText(err?.message),
      });
      sendJson(res, 500, { error: "server_error", error_description: "Could not load reminders." });
      return;
    }

    const hasMore = snapshot.docs.length > limitCheck.limit;
    const pageDocs = hasMore ? snapshot.docs.slice(0, limitCheck.limit) : snapshot.docs;
    const data = [];
    for (const docSnap of pageDocs) {
      const raw = docSnap.data() || {};
      if (raw.userId !== auth.uid || raw.eventId !== eventId) continue;
      data.push(serializeReminder(docSnap.id, raw));
    }

    const nextCursor =
      hasMore && pageDocs.length > 0
        ? encodeCursor({
            uid: auth.uid,
            route: routeKey,
            filtersHash,
            lastId: pageDocs[pageDocs.length - 1].id,
          })
        : null;

    await writeAuditSafe({
      event: "agent_event_reminders_list",
      uid: auth.uid,
      clientId: auth.clientId,
      scopes: auth.scopes,
      requestId,
    });

    sendJson(res, 200, {
      data,
      pagination: {
        limit: limitCheck.limit,
        nextCursor,
        hasMore,
      },
    });
  }

  return async function agentApiHandler(req, res) {
    const requestId = crypto.randomUUID();
    try {
      const routePath = normalizeRoutePath(req);
      if (routePath === "/agent/oauth/approve") {
        await handleApprove(req, res, requestId);
        return;
      }
      if (routePath === "/agent/oauth/token") {
        await handleToken(req, res, requestId);
        return;
      }
      if (routePath === "/agent/oauth/revoke") {
        await handleRevoke(req, res, requestId);
        return;
      }
      if (routePath === "/agent/v1/me") {
        await handleMe(req, res, requestId);
        return;
      }
      if (routePath === "/agent/v1/events") {
        await handleListEvents(req, res, requestId);
        return;
      }
      if (routePath === "/agent/v1/reminders") {
        await handleListReminders(req, res, requestId);
        return;
      }
      const eventRemindersMatch = EVENT_REMINDERS_ROUTE_RE.exec(routePath);
      if (eventRemindersMatch) {
        await handleListEventReminders(req, res, requestId, eventRemindersMatch[1]);
        return;
      }
      const eventDetailMatch = EVENT_DETAIL_ROUTE_RE.exec(routePath);
      if (eventDetailMatch) {
        await handleGetEvent(req, res, requestId, eventDetailMatch[1]);
        return;
      }
      sendJson(res, 404, { error: "not_found", error_description: "Endpoint not found." });
    } catch (err) {
      logger.error("agent_api_unhandled_error", {
        requestId,
        detail: redactSensitiveText(err?.message),
      });
      if (!res.headersSent) {
        sendJson(res, 500, { error: "server_error", error_description: "Internal server error." });
      }
    }
  };
}

module.exports = {
  OAUTH_CLIENTS_COLLECTION,
  OAUTH_AUTH_CODES_COLLECTION,
  AGENT_ACCESS_TOKENS_COLLECTION,
  OAUTH_RATE_LIMITS_COLLECTION,
  AGENT_AUDIT_LOGS_COLLECTION,
  EVENTS_COLLECTION,
  REMINDERS_COLLECTION,
  MAX_BODY_BYTES,
  DEFAULT_PAGE_LIMIT,
  MAX_PAGE_LIMIT,
  RECENT_AUTH_WINDOW_SECONDS,
  RATE_LIMITS,
  ALLOWED_WHATSAPP_STATUS_FILTERS,
  ALLOWED_VOICE_CALL_STATUS_FILTERS,
  serializeEvent,
  serializeReminder,
  validateConfiguredOrigin,
  createAgentApiHandler,
};
