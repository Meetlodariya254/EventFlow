// Browser-safe OAuth 2.1 request/response validation and approval API helpers (Stage A5.2.4).
// Zero external dependencies; safe for Vite bundles and Node.js unit testing.
// Frontend validation improves UX and enforces defense-in-depth; backend validation remains authoritative.

export const EXPECTED_CLIENT_ID = 'eventflow-agensi-local';
export const EXPECTED_RESPONSE_TYPE = 'code';
export const EXPECTED_CHALLENGE_METHOD = 'S256';
export const ALLOWED_REDIRECT_PATH = '/callback';
export const MIN_LOOPBACK_PORT = 1024;
export const MAX_LOOPBACK_PORT = 65535;
export const CLOUD_FUNCTIONS_REGION = 'asia-south1';

export const INITIAL_AGENT_SCOPES = Object.freeze(['events:read', 'reminders:read']);
export const FUTURE_DISABLED_SCOPES = Object.freeze([
  'events:create',
  'events:update',
  'events:cancel',
]);

export const SCOPE_DETAILS = Object.freeze({
  'events:read': Object.freeze({
    scope: 'events:read',
    title: 'Events Access',
    description: 'The AI Agent can view your EventFlow events.',
  }),
  'reminders:read': Object.freeze({
    scope: 'reminders:read',
    title: 'Reminder Status Access',
    description: 'The AI Agent can view the status of your event reminders.',
  }),
});

export const AGENT_CAPABILITY_DENIALS = Object.freeze([
  'Cannot send WhatsApp messages.',
  'Cannot initiate Twilio voice calls.',
  'Cannot read Green API credentials.',
  'Cannot access Twilio credentials.',
  'Cannot change reminder dispatch status.',
  "Cannot access another user's account.",
]);

const INITIAL_SCOPE_SET = new Set(INITIAL_AGENT_SCOPES);
const FUTURE_SCOPE_SET = new Set(FUTURE_DISABLED_SCOPES);
const REQUIRED_QUERY_KEYS = Object.freeze([
  'response_type',
  'client_id',
  'redirect_uri',
  'code_challenge',
  'code_challenge_method',
  'state',
  'scope',
]);
const REQUIRED_KEY_SET = new Set(REQUIRED_QUERY_KEYS);

const CODE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
const STATE_RE = /^[A-Za-z0-9_-]{43,128}$/;
const AUTH_CODE_RE = /^ef_ac_[A-Za-z0-9_-]{43}$/;
const PROJECT_ID_RE = /^[a-z][a-z0-9-]{4,30}$/;
const RAW_LOOPBACK_REDIRECT_RE = /^http:\/\/(127\.0\.0\.1|\[::1\]):(\d{1,5})\/callback$/;
const SCOPE_TOKEN_RE = /^[a-z][a-z0-9:_-]{1,63}$/;
const CONTROL_OR_WHITESPACE_RE = /[\s\x00-\x1f\x7f]/; // eslint-disable-line no-control-regex

function hasControlOrWhitespace(text) {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function validateLoopbackRedirectUri(redirectUri) {
  if (typeof redirectUri !== 'string' || redirectUri.length === 0) {
    return { valid: false, reason: 'missing_redirect_uri' };
  }
  if (hasControlOrWhitespace(redirectUri)) {
    return { valid: false, reason: 'invalid_redirect_uri_chars' };
  }

  const match = RAW_LOOPBACK_REDIRECT_RE.exec(redirectUri);
  if (!match) {
    return { valid: false, reason: 'disallowed_redirect_uri' };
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
    return { valid: false, reason: 'invalid_loopback_port' };
  }

  let parsed;
  try {
    parsed = new URL(redirectUri);
  } catch {
    return { valid: false, reason: 'malformed_redirect_uri' };
  }

  if (
    parsed.protocol !== 'http:' ||
    (parsed.hostname !== '127.0.0.1' && parsed.hostname !== '[::1]') ||
    parsed.hostname !== rawHost ||
    parsed.port !== portStr ||
    parsed.pathname !== ALLOWED_REDIRECT_PATH ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    `${parsed.origin}${parsed.pathname}` !== redirectUri
  ) {
    return { valid: false, reason: 'redirect_uri_normalization_mismatch' };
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

function parseRawQueryStrict(search) {
  if (typeof search !== 'string') return { ok: false, reason: 'invalid_query' };
  const stripped = search.startsWith('?') ? search.slice(1) : search;
  if (!stripped) return { ok: false, reason: 'missing_parameters' };
  if (stripped.includes('#')) return { ok: false, reason: 'fragment_not_allowed' };

  const map = Object.create(null);
  const parts = stripped.split('&');
  for (const part of parts) {
    if (!part) return { ok: false, reason: 'malformed_query' };
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) return { ok: false, reason: 'malformed_query' };

    let key;
    let value;
    try {
      key = decodeURIComponent(part.slice(0, eqIndex).replace(/\+/g, ' '));
      value = decodeURIComponent(part.slice(eqIndex + 1).replace(/\+/g, ' '));
    } catch {
      return { ok: false, reason: 'malformed_encoding' };
    }

    if (Object.prototype.hasOwnProperty.call(map, key)) {
      return { ok: false, reason: 'duplicate_parameter' };
    }
    map[key] = value;
  }

  return { ok: true, params: map };
}

function validateScopeString(scopeValue) {
  if (typeof scopeValue !== 'string' || scopeValue.length === 0) {
    return { valid: false, reason: 'missing_scope' };
  }
  if (scopeValue !== scopeValue.trim() || CONTROL_OR_WHITESPACE_RE.test(scopeValue.replace(/ /g, ''))) {
    return { valid: false, reason: 'malformed_scope' };
  }
  const parts = scopeValue.split(' ');
  if (parts.some((p) => p.length === 0)) {
    return { valid: false, reason: 'malformed_scope' };
  }

  const seen = new Set();
  const scopes = [];
  for (const scope of parts) {
    if (!SCOPE_TOKEN_RE.test(scope)) {
      return { valid: false, reason: 'malformed_scope' };
    }
    if (seen.has(scope)) {
      return { valid: false, reason: 'duplicate_scope' };
    }
    seen.add(scope);
    if (FUTURE_SCOPE_SET.has(scope)) {
      return { valid: false, reason: 'disabled_write_scope' };
    }
    if (!INITIAL_SCOPE_SET.has(scope)) {
      return { valid: false, reason: 'unknown_scope' };
    }
    scopes.push(scope);
  }

  return {
    valid: true,
    scopes: Object.freeze(scopes),
    scopeString: scopes.join(' '),
    reason: null,
  };
}

function invalidAuthRequest(reason) {
  return {
    valid: false,
    request: null,
    reason,
    error:
      'This authorization request is invalid or incomplete. Please restart authorization from your local AI Agent.',
  };
}

export function parseAndValidateAuthorizeQuery(search) {
  const parsedQuery = parseRawQueryStrict(search);
  if (!parsedQuery.ok) {
    return invalidAuthRequest(parsedQuery.reason);
  }

  const params = parsedQuery.params;
  const keys = Object.keys(params);
  for (const key of keys) {
    if (!REQUIRED_KEY_SET.has(key)) {
      return invalidAuthRequest('unexpected_parameter');
    }
  }
  for (const requiredKey of REQUIRED_QUERY_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(params, requiredKey) || !params[requiredKey]) {
      return invalidAuthRequest('missing_parameter');
    }
  }

  if (params.response_type !== EXPECTED_RESPONSE_TYPE) {
    return invalidAuthRequest('unsupported_response_type');
  }
  if (params.client_id !== EXPECTED_CLIENT_ID) {
    return invalidAuthRequest('invalid_client_id');
  }
  if (params.code_challenge_method !== EXPECTED_CHALLENGE_METHOD) {
    return invalidAuthRequest('unsupported_challenge_method');
  }
  if (!CODE_CHALLENGE_RE.test(params.code_challenge)) {
    return invalidAuthRequest('invalid_code_challenge');
  }
  if (!STATE_RE.test(params.state)) {
    return invalidAuthRequest('invalid_state');
  }

  const redirectCheck = validateLoopbackRedirectUri(params.redirect_uri);
  if (!redirectCheck.valid) {
    return invalidAuthRequest(redirectCheck.reason);
  }

  const scopeCheck = validateScopeString(params.scope);
  if (!scopeCheck.valid) {
    return invalidAuthRequest(scopeCheck.reason);
  }

  return {
    valid: true,
    request: Object.freeze({
      response_type: EXPECTED_RESPONSE_TYPE,
      client_id: EXPECTED_CLIENT_ID,
      redirect_uri: redirectCheck.redirectUri,
      code_challenge: params.code_challenge,
      code_challenge_method: EXPECTED_CHALLENGE_METHOD,
      state: params.state,
      scopes: scopeCheck.scopes,
      scopeString: scopeCheck.scopeString,
    }),
    reason: null,
    error: null,
  };
}

export function buildApproveEndpointUrl(projectId) {
  if (typeof projectId !== 'string' || !PROJECT_ID_RE.test(projectId.trim())) {
    return null;
  }
  return `https://${CLOUD_FUNCTIONS_REGION}-${projectId.trim()}.cloudfunctions.net/agentApi/agent/oauth/approve`;
}

export function buildApproveRequestBody(oauthRequest, decision) {
  if (decision !== 'approve' && decision !== 'deny') {
    throw new TypeError('Invalid authorization decision.');
  }
  return {
    client_id: oauthRequest.client_id,
    redirect_uri: oauthRequest.redirect_uri,
    response_type: oauthRequest.response_type,
    scope: [...oauthRequest.scopes],
    state: oauthRequest.state,
    code_challenge: oauthRequest.code_challenge,
    code_challenge_method: oauthRequest.code_challenge_method,
    decision,
  };
}

export function validateCallbackRedirectUrl(returnedUrl, originalRequest, expectedDecision) {
  if (typeof returnedUrl !== 'string' || returnedUrl.length === 0) {
    return { valid: false, redirectUrl: null, reason: 'missing_redirect_url' };
  }
  if (hasControlOrWhitespace(returnedUrl)) {
    return { valid: false, redirectUrl: null, reason: 'invalid_redirect_chars' };
  }

  let parsed;
  try {
    parsed = new URL(returnedUrl);
  } catch {
    return { valid: false, redirectUrl: null, reason: 'malformed_redirect_url' };
  }

  if (parsed.username !== '' || parsed.password !== '' || parsed.hash !== '') {
    return { valid: false, redirectUrl: null, reason: 'disallowed_redirect_components' };
  }

  const baseUrl = `${parsed.origin}${parsed.pathname}`;
  if (baseUrl !== originalRequest?.redirect_uri || !validateLoopbackRedirectUri(baseUrl).valid) {
    return { valid: false, redirectUrl: null, reason: 'redirect_origin_mismatch' };
  }

  const parsedQuery = parseRawQueryStrict(parsed.search);
  if (!parsedQuery.ok) {
    return { valid: false, redirectUrl: null, reason: parsedQuery.reason };
  }

  const params = parsedQuery.params;
  const keys = Object.keys(params);

  if (expectedDecision === 'approve') {
    if (
      keys.length !== 2 ||
      !Object.prototype.hasOwnProperty.call(params, 'code') ||
      !Object.prototype.hasOwnProperty.call(params, 'state')
    ) {
      return { valid: false, redirectUrl: null, reason: 'unexpected_callback_parameters' };
    }
    if (params.state !== originalRequest.state) {
      return { valid: false, redirectUrl: null, reason: 'state_mismatch' };
    }
    if (!AUTH_CODE_RE.test(params.code)) {
      return { valid: false, redirectUrl: null, reason: 'invalid_authorization_code' };
    }
    return { valid: true, redirectUrl: returnedUrl, reason: null };
  }

  if (expectedDecision === 'deny') {
    if (
      keys.length !== 2 ||
      !Object.prototype.hasOwnProperty.call(params, 'error') ||
      !Object.prototype.hasOwnProperty.call(params, 'state')
    ) {
      return { valid: false, redirectUrl: null, reason: 'unexpected_callback_parameters' };
    }
    if (params.state !== originalRequest.state) {
      return { valid: false, redirectUrl: null, reason: 'state_mismatch' };
    }
    if (params.error !== 'access_denied') {
      return { valid: false, redirectUrl: null, reason: 'invalid_denial_error' };
    }
    return { valid: true, redirectUrl: returnedUrl, reason: null };
  }

  return { valid: false, redirectUrl: null, reason: 'invalid_decision' };
}

export function mapApproveApiError(status, payload) {
  const code = typeof payload?.error === 'string' ? payload.error : '';

  switch (code) {
    case 'email_not_verified':
      return {
        code,
        message: 'Please verify your email address before authorizing this AI Agent.',
      };
    case 'recent_login_required':
      return {
        code,
        message: 'For your security, please re-enter your password to confirm this request.',
      };
    case 'invalid_client':
      return {
        code,
        message: 'This client application is not authorized or has been disabled.',
      };
    case 'invalid_redirect_uri':
      return {
        code,
        message: 'The requested callback address is not permitted.',
      };
    case 'invalid_scope':
      return {
        code,
        message: 'One or more requested permissions are not supported.',
      };
    case 'invalid_request':
      return {
        code,
        message: 'The authorization request could not be validated. Please restart from your local AI Agent.',
      };
    case 'unauthenticated':
      return {
        code,
        message: 'Your sign-in session is no longer valid. Please sign in again.',
      };
    case 'rate_limited':
    case 'rate_limit_exceeded':
      return {
        code: 'rate_limited',
        message: 'Too many authorization attempts. Please wait a few minutes and try again.',
      };
    default:
      if (status === 429) {
        return {
          code: 'rate_limited',
          message: 'Too many authorization attempts. Please wait a few minutes and try again.',
        };
      }
      if (status === 401) {
        return {
          code: 'unauthenticated',
          message: 'Your sign-in session is no longer valid. Please sign in again.',
        };
      }
      return {
        code: 'server_error',
        message: 'Authorization could not be completed right now. Please try again later.',
      };
  }
}

export async function submitAgentDecision({
  fetchImpl = globalThis.fetch,
  endpointUrl,
  oauthRequest,
  decision,
  idToken = null,
}) {
  if (!endpointUrl) {
    return {
      ok: false,
      code: 'server_error',
      message: 'Authorization service is not configured.',
    };
  }

  const headers = {
    'Content-Type': 'application/json',
  };

  if (decision === 'approve') {
    if (typeof idToken !== 'string' || !idToken.trim()) {
      return {
        ok: false,
        code: 'unauthenticated',
        message: 'Please sign in to approve this authorization request.',
      };
    }
    headers.Authorization = `Bearer ${idToken.trim()}`;
  }

  let response;
  try {
    response = await fetchImpl(endpointUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(buildApproveRequestBody(oauthRequest, decision)),
    });
  } catch {
    return {
      ok: false,
      code: 'network_error',
      message: 'Unable to reach the authorization server. Please check your connection and try again.',
    };
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const mapped = mapApproveApiError(response.status, payload);
    return {
      ok: false,
      code: mapped.code,
      message: mapped.message,
    };
  }

  const callbackCheck = validateCallbackRedirectUrl(
    payload?.redirectUrl,
    oauthRequest,
    decision
  );
  if (!callbackCheck.valid) {
    return {
      ok: false,
      code: 'invalid_callback_redirect',
      message: 'Received an unsafe callback redirect from the authorization server. Navigation was blocked.',
    };
  }

  return {
    ok: true,
    redirectUrl: callbackCheck.redirectUrl,
  };
}
