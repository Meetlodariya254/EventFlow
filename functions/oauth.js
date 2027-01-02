// Pure OAuth 2.1 cryptographic, PKCE S256, loopback URI, scope, and public-client
// validation helpers for EventFlow's local AI Agent integration (Stage A5.2.2).
//
// Zero external dependencies (Node.js built-ins only: node:crypto, node:url).
// Does not touch Firebase, Firestore, Express, env vars, filesystem, or network.
// Does not generate refresh tokens or persist/log any codes, tokens, or verifiers.

const crypto = require("node:crypto");
const { URL } = require("node:url");

const RANDOM_BYTE_LENGTH = 32;
const AUTH_CODE_PREFIX = "ef_ac_";
const ACCESS_TOKEN_PREFIX = "ef_at_";
const AUTH_CODE_TTL_SECONDS = 60;
const ACCESS_TOKEN_TTL_SECONDS = 900;
const PKCE_CHALLENGE_METHOD = "S256";
const PUBLIC_CLIENT_TYPE = "public_native";
const ALLOWED_REDIRECT_PATH = "/callback";
const MIN_LOOPBACK_PORT = 1024;
const MAX_LOOPBACK_PORT = 65535;

const INITIAL_AGENT_SCOPES = Object.freeze(["events:read", "reminders:read"]);
const FUTURE_DISABLED_SCOPES = Object.freeze([
  "events:create",
  "events:update",
  "events:cancel",
]);
const INITIAL_SCOPE_SET = new Set(INITIAL_AGENT_SCOPES);
const FUTURE_SCOPE_SET = new Set(FUTURE_DISABLED_SCOPES);
const ALLOWED_CLIENT_CONFIG_KEYS = new Set([
  "clientId",
  "clientType",
  "enabled",
  "allowedRedirectPaths",
  "allowedScopes",
]);

// RFC 7636 §4.1 unreserved character set and length range (43..128).
const CODE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
// SHA-256 digest (32 bytes) encoded as unpadded base64url is always 43 chars.
const CODE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
// State generated from at least 32 CSPRNG bytes in unpadded base64url (43..128 chars).
const STATE_RE = /^[A-Za-z0-9_-]{43,128}$/;
const AUTH_CODE_RE = /^ef_ac_[A-Za-z0-9_-]{43}$/;
const ACCESS_TOKEN_RE = /^ef_at_[A-Za-z0-9_-]{43}$/;
const CLIENT_ID_RE = /^[a-z0-9][a-z0-9_-]{2,63}$/;
const RAW_LOOPBACK_REDIRECT_RE =
  /^http:\/\/(127\.0\.0\.1|\[::1\]):(\d{1,5})\/callback$/;
const CONTROL_OR_WHITESPACE_RE = /[\s\x00-\x1f\x7f]/;
const SCOPE_TOKEN_RE = /^[a-z][a-z0-9:_-]{1,63}$/;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

// Note: length checks before crypto.timingSafeEqual are not themselves constant-time,
// because crypto.timingSafeEqual requires equal-length byte buffers.
function constantTimeEqual(a, b) {
  let bufA;
  let bufB;

  if (typeof a === "string" && typeof b === "string") {
    bufA = Buffer.from(a, "utf8");
    bufB = Buffer.from(b, "utf8");
  } else if (Buffer.isBuffer(a) && Buffer.isBuffer(b)) {
    bufA = a;
    bufB = b;
  } else if (a instanceof Uint8Array && b instanceof Uint8Array) {
    bufA = Buffer.from(a.buffer, a.byteOffset, a.byteLength);
    bufB = Buffer.from(b.buffer, b.byteOffset, b.byteLength);
  } else {
    return false;
  }

  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function sha256Hex(value) {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError("Input must be a non-empty string.");
  }
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function sha256Base64Url(value) {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError("Input must be a non-empty string.");
  }
  return crypto.createHash("sha256").update(value, "utf8").digest("base64url");
}

function generateCodeVerifier() {
  return crypto.randomBytes(RANDOM_BYTE_LENGTH).toString("base64url");
}

function validateCodeVerifier(verifier) {
  return typeof verifier === "string" && CODE_VERIFIER_RE.test(verifier);
}

function createCodeChallenge(verifier) {
  if (!validateCodeVerifier(verifier)) {
    throw new TypeError("Invalid PKCE code verifier.");
  }
  return crypto.createHash("sha256").update(verifier, "ascii").digest("base64url");
}

function validateCodeChallenge(challenge) {
  return typeof challenge === "string" && CODE_CHALLENGE_RE.test(challenge);
}

function verifyCodeChallenge(verifier, challenge, method = PKCE_CHALLENGE_METHOD) {
  // Only S256 is supported; plain or missing/unknown methods are rejected.
  if (method !== PKCE_CHALLENGE_METHOD) return false;
  if (!validateCodeVerifier(verifier) || !validateCodeChallenge(challenge)) {
    return false;
  }
  const computed = createCodeChallenge(verifier);
  return constantTimeEqual(computed, challenge);
}

function generateState() {
  return crypto.randomBytes(RANDOM_BYTE_LENGTH).toString("base64url");
}

function validateState(state) {
  return typeof state === "string" && STATE_RE.test(state);
}

function compareState(expected, received) {
  if (!validateState(expected) || !validateState(received)) {
    return false;
  }
  return constantTimeEqual(expected, received);
}

function generateAuthorizationCode() {
  return AUTH_CODE_PREFIX + crypto.randomBytes(RANDOM_BYTE_LENGTH).toString("base64url");
}

function validateAuthorizationCode(code) {
  return typeof code === "string" && AUTH_CODE_RE.test(code);
}

function generateAccessToken() {
  return ACCESS_TOKEN_PREFIX + crypto.randomBytes(RANDOM_BYTE_LENGTH).toString("base64url");
}

function validateAccessToken(token) {
  return typeof token === "string" && ACCESS_TOKEN_RE.test(token);
}

function invalidRedirect(reason) {
  return {
    valid: false,
    redirectUri: null,
    host: null,
    port: null,
    pathname: null,
    reason,
  };
}

function validateLoopbackRedirectUri(redirectUri) {
  if (typeof redirectUri !== "string" || redirectUri.length === 0) {
    return invalidRedirect("missing_or_invalid_type");
  }
  if (CONTROL_OR_WHITESPACE_RE.test(redirectUri)) {
    return invalidRedirect("contains_whitespace_or_control_chars");
  }

  // Strict raw-input check prevents Node's URL parser from silently normalizing
  // alternate IP representations (e.g., 127.1, decimal, hex, or octal IPv4).
  const match = RAW_LOOPBACK_REDIRECT_RE.exec(redirectUri);
  if (!match) {
    return invalidRedirect("disallowed_redirect_uri_format");
  }

  const rawHost = match[1];
  const portStr = match[2];
  const port = Number(portStr);
  if (
    !Number.isInteger(port) ||
    String(port) !== portStr ||
    port < MIN_LOOPBACK_PORT ||
    port > MAX_LOOPBACK_PORT
  ) {
    return invalidRedirect("invalid_loopback_port");
  }

  let parsed;
  try {
    parsed = new URL(redirectUri);
  } catch {
    return invalidRedirect("malformed_url");
  }

  if (parsed.protocol !== "http:") {
    return invalidRedirect("disallowed_scheme");
  }
  if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "[::1]") {
    return invalidRedirect("disallowed_host");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return invalidRedirect("userinfo_not_allowed");
  }
  if (parsed.port !== portStr || parsed.pathname !== ALLOWED_REDIRECT_PATH) {
    return invalidRedirect("invalid_port_or_path");
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    return invalidRedirect("query_or_fragment_not_allowed");
  }
  if (parsed.hostname !== rawHost || `${parsed.origin}${parsed.pathname}` !== redirectUri) {
    return invalidRedirect("url_normalization_mismatch");
  }

  return {
    valid: true,
    redirectUri,
    host: rawHost,
    port,
    pathname: ALLOWED_REDIRECT_PATH,
    reason: null,
  };
}

function invalidScopes(reason) {
  return {
    valid: false,
    scopes: [],
    scopeString: "",
    reason,
  };
}

function parseScopeInput(input) {
  if (typeof input === "string") {
    if (input.length === 0 || input !== input.trim() || CONTROL_OR_WHITESPACE_RE.test(input.replace(/ /g, ""))) {
      return null;
    }
    const parts = input.split(" ");
    if (parts.some((p) => p.length === 0)) return null;
    return parts;
  }
  if (Array.isArray(input)) {
    if (input.length === 0) return null;
    return input;
  }
  return null;
}

function validateRequestedScopes(requestedScopes, allowedScopes = INITIAL_AGENT_SCOPES) {
  const requested = parseScopeInput(requestedScopes);
  if (!requested || requested.length === 0) {
    return invalidScopes("missing_or_invalid_scopes");
  }

  if (!Array.isArray(allowedScopes) || allowedScopes.length === 0) {
    return invalidScopes("invalid_allowed_scopes");
  }

  const allowedSet = new Set();
  for (const s of allowedScopes) {
    if (typeof s !== "string" || !SCOPE_TOKEN_RE.test(s) || allowedSet.has(s)) {
      return invalidScopes("invalid_allowed_scopes");
    }
    allowedSet.add(s);
  }

  const seen = new Set();
  const validated = [];
  for (const scope of requested) {
    if (typeof scope !== "string" || !SCOPE_TOKEN_RE.test(scope)) {
      return invalidScopes("malformed_scope");
    }
    if (seen.has(scope)) {
      return invalidScopes("duplicate_scope");
    }
    seen.add(scope);

    if (FUTURE_SCOPE_SET.has(scope)) {
      return invalidScopes("disabled_write_scope");
    }
    if (!INITIAL_SCOPE_SET.has(scope)) {
      return invalidScopes("unknown_scope");
    }
    if (!allowedSet.has(scope)) {
      return invalidScopes("scope_not_allowed_for_client");
    }
    validated.push(scope);
  }

  return {
    valid: true,
    scopes: validated,
    scopeString: validated.join(" "),
    reason: null,
  };
}

function validatePublicClientConfig(clientConfig) {
  if (!isPlainObject(clientConfig)) {
    return { valid: false, client: null, reason: "invalid_client_config" };
  }

  for (const key of Object.keys(clientConfig)) {
    if (!ALLOWED_CLIENT_CONFIG_KEYS.has(key)) {
      return { valid: false, client: null, reason: "disallowed_client_field" };
    }
  }

  const { clientId, clientType, enabled, allowedRedirectPaths, allowedScopes } = clientConfig;

  if (typeof clientId !== "string" || !CLIENT_ID_RE.test(clientId)) {
    return { valid: false, client: null, reason: "invalid_client_id" };
  }
  if (clientType !== PUBLIC_CLIENT_TYPE) {
    return { valid: false, client: null, reason: "unsupported_client_type" };
  }
  if (typeof enabled !== "boolean") {
    return { valid: false, client: null, reason: "invalid_enabled_flag" };
  }
  if (!enabled) {
    return { valid: false, client: null, reason: "client_disabled" };
  }
  if (
    !Array.isArray(allowedRedirectPaths) ||
    allowedRedirectPaths.length !== 1 ||
    allowedRedirectPaths[0] !== ALLOWED_REDIRECT_PATH
  ) {
    return { valid: false, client: null, reason: "invalid_allowed_redirect_paths" };
  }

  const scopeCheck = validateRequestedScopes(allowedScopes, INITIAL_AGENT_SCOPES);
  if (!scopeCheck.valid) {
    return { valid: false, client: null, reason: scopeCheck.reason };
  }

  return {
    valid: true,
    client: Object.freeze({
      clientId,
      clientType,
      enabled,
      allowedRedirectPaths: Object.freeze([ALLOWED_REDIRECT_PATH]),
      allowedScopes: Object.freeze([...scopeCheck.scopes]),
    }),
    reason: null,
  };
}

module.exports = {
  RANDOM_BYTE_LENGTH,
  AUTH_CODE_PREFIX,
  ACCESS_TOKEN_PREFIX,
  AUTH_CODE_TTL_SECONDS,
  ACCESS_TOKEN_TTL_SECONDS,
  PKCE_CHALLENGE_METHOD,
  PUBLIC_CLIENT_TYPE,
  ALLOWED_REDIRECT_PATH,
  MIN_LOOPBACK_PORT,
  MAX_LOOPBACK_PORT,
  INITIAL_AGENT_SCOPES,
  FUTURE_DISABLED_SCOPES,
  constantTimeEqual,
  sha256Hex,
  sha256Base64Url,
  generateCodeVerifier,
  validateCodeVerifier,
  createCodeChallenge,
  validateCodeChallenge,
  verifyCodeChallenge,
  generateState,
  validateState,
  compareState,
  generateAuthorizationCode,
  validateAuthorizationCode,
  generateAccessToken,
  validateAccessToken,
  validateLoopbackRedirectUri,
  validateRequestedScopes,
  validatePublicClientConfig,
};
