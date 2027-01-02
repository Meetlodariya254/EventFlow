import test from 'node:test';
import assert from 'node:assert/strict';

import {
  EXPECTED_CLIENT_ID,
  INITIAL_AGENT_SCOPES,
  buildApproveEndpointUrl,
  buildApproveRequestBody,
  mapApproveApiError,
  parseAndValidateAuthorizeQuery,
  submitAgentDecision,
  validateCallbackRedirectUrl,
  validateLoopbackRedirectUri,
} from './agentOAuth.js';

const VALID_CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const VALID_STATE = 'a'.repeat(43);
const VALID_REDIRECT = 'http://127.0.0.1:49152/callback';
const VALID_CODE = 'ef_ac_' + 'b'.repeat(43);

function makeQuery(overrides = {}) {
  const base = {
    response_type: 'code',
    client_id: EXPECTED_CLIENT_ID,
    redirect_uri: VALID_REDIRECT,
    code_challenge: VALID_CHALLENGE,
    code_challenge_method: 'S256',
    state: VALID_STATE,
    scope: 'events:read reminders:read',
    ...overrides,
  };
  return (
    '?' +
    Object.entries(base)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join('&')
  );
}

test('validateLoopbackRedirectUri accepts only strict literal loopback callback URLs', () => {
  assert.equal(validateLoopbackRedirectUri('http://127.0.0.1:1024/callback').valid, true);
  assert.equal(validateLoopbackRedirectUri('http://127.0.0.1:49152/callback').valid, true);
  assert.equal(validateLoopbackRedirectUri('http://127.0.0.1:65535/callback').valid, true);
  assert.equal(validateLoopbackRedirectUri('http://[::1]:49152/callback').valid, true);

  for (const bad of [
    'http://localhost:49152/callback',
    'http://0.0.0.0:49152/callback',
    'http://192.168.1.5:49152/callback',
    'http://evil.example:49152/callback',
    'http://127.0.0.1:0/callback',
    'http://127.0.0.1:80/callback',
    'http://127.0.0.1:65536/callback',
    'http://127.0.0.1:49152/other',
    'http://127.0.0.1:49152/callback/',
    'https://127.0.0.1:49152/callback',
    'http://127.1:49152/callback',
    'http://user@127.0.0.1:49152/callback',
    'http://127.0.0.1:49152/callback?x=1',
    'http://127.0.0.1:49152/callback#f',
    '',
    null,
  ]) {
    assert.equal(validateLoopbackRedirectUri(bad).valid, false);
  }
});

test('parseAndValidateAuthorizeQuery validates valid subsets and rejects invalid requests', () => {
  const full = parseAndValidateAuthorizeQuery(makeQuery());
  assert.equal(full.valid, true);
  assert.deepEqual(full.request.scopes, INITIAL_AGENT_SCOPES);

  const single = parseAndValidateAuthorizeQuery(makeQuery({ scope: 'events:read' }));
  assert.equal(single.valid, true);
  assert.deepEqual(single.request.scopes, ['events:read']);

  // Missing, duplicate, unexpected, bad client, bad redirect, bad scopes, plain PKCE
  assert.equal(parseAndValidateAuthorizeQuery(makeQuery({ state: undefined })).valid, false);
  assert.equal(parseAndValidateAuthorizeQuery(makeQuery() + `&state=${VALID_STATE}`).reason, 'duplicate_parameter');
  assert.equal(parseAndValidateAuthorizeQuery(makeQuery({ extra: '1' })).reason, 'unexpected_parameter');
  assert.equal(parseAndValidateAuthorizeQuery(makeQuery({ client_id: 'other-client' })).reason, 'invalid_client_id');
  assert.equal(parseAndValidateAuthorizeQuery(makeQuery({ redirect_uri: 'http://localhost:49152/callback' })).valid, false);
  assert.equal(parseAndValidateAuthorizeQuery(makeQuery({ scope: 'events:create' })).reason, 'disabled_write_scope');
  assert.equal(parseAndValidateAuthorizeQuery(makeQuery({ scope: 'events:read events:read' })).reason, 'duplicate_scope');
  assert.equal(parseAndValidateAuthorizeQuery(makeQuery({ scope: 'admin:all' })).reason, 'unknown_scope');
  assert.equal(parseAndValidateAuthorizeQuery(makeQuery({ code_challenge_method: 'plain' })).valid, false);
  assert.equal(parseAndValidateAuthorizeQuery(makeQuery({ code_challenge: 'bad' })).valid, false);
  assert.equal(parseAndValidateAuthorizeQuery(makeQuery({ response_type: 'token' })).valid, false);
});

test('buildApproveEndpointUrl derives asia-south1 Cloud Functions URL safely', () => {
  assert.equal(
    buildApproveEndpointUrl('demo-eventflow'),
    'https://asia-south1-demo-eventflow.cloudfunctions.net/agentApi/agent/oauth/approve'
  );
  assert.equal(buildApproveEndpointUrl(''), null);
  assert.equal(buildApproveEndpointUrl('BAD_PROJECT/evil'), null);
});

test('validateCallbackRedirectUrl blocks malicious external, duplicate, mismatched, and code-on-deny redirects', () => {
  const { request } = parseAndValidateAuthorizeQuery(makeQuery());

  assert.equal(
    validateCallbackRedirectUrl(`${VALID_REDIRECT}?code=${VALID_CODE}&state=${VALID_STATE}`, request, 'approve').valid,
    true
  );
  assert.equal(
    validateCallbackRedirectUrl(`${VALID_REDIRECT}?error=access_denied&state=${VALID_STATE}`, request, 'deny').valid,
    true
  );

  // External host, port swap, wrong state, duplicate params, unexpected param, code on deny
  assert.equal(
    validateCallbackRedirectUrl(`https://evil.example/callback?code=${VALID_CODE}&state=${VALID_STATE}`, request, 'approve').valid,
    false
  );
  assert.equal(
    validateCallbackRedirectUrl(`http://127.0.0.1:49153/callback?code=${VALID_CODE}&state=${VALID_STATE}`, request, 'approve').valid,
    false
  );
  assert.equal(
    validateCallbackRedirectUrl(`${VALID_REDIRECT}?code=${VALID_CODE}&state=${'z'.repeat(43)}`, request, 'approve').valid,
    false
  );
  assert.equal(
    validateCallbackRedirectUrl(`${VALID_REDIRECT}?code=${VALID_CODE}&code=${VALID_CODE}&state=${VALID_STATE}`, request, 'approve').valid,
    false
  );
  assert.equal(
    validateCallbackRedirectUrl(`${VALID_REDIRECT}?code=${VALID_CODE}&state=${VALID_STATE}&extra=1`, request, 'approve').valid,
    false
  );
  assert.equal(
    validateCallbackRedirectUrl(`${VALID_REDIRECT}?code=${VALID_CODE}&state=${VALID_STATE}`, request, 'deny').valid,
    false
  );
});

test('submitAgentDecision sends Bearer token only on approve, never on deny, and maps errors safely', async () => {
  const { request } = parseAndValidateAuthorizeQuery(makeQuery({ scope: 'events:read' }));
  const endpointUrl = buildApproveEndpointUrl('demo-eventflow');
  const seen = [];

  const mockFetch = async (url, opts) => {
    seen.push({ url, opts });
    const parsedBody = JSON.parse(opts.body);
    if (parsedBody.decision === 'deny') {
      return {
        ok: true,
        status: 200,
        async json() {
          return { redirectUrl: `${VALID_REDIRECT}?error=access_denied&state=${VALID_STATE}` };
        },
      };
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return { redirectUrl: `${VALID_REDIRECT}?code=${VALID_CODE}&state=${VALID_STATE}` };
      },
    };
  };

  const approveRes = await submitAgentDecision({
    fetchImpl: mockFetch,
    endpointUrl,
    oauthRequest: request,
    decision: 'approve',
    idToken: 'mock_firebase_id_token',
  });
  assert.equal(approveRes.ok, true);
  assert.equal(seen[0].opts.headers.Authorization, 'Bearer mock_firebase_id_token');
  assert.deepEqual(JSON.parse(seen[0].opts.body), buildApproveRequestBody(request, 'approve'));

  const denyRes = await submitAgentDecision({
    fetchImpl: mockFetch,
    endpointUrl,
    oauthRequest: request,
    decision: 'deny',
    idToken: 'should_not_be_sent',
  });
  assert.equal(denyRes.ok, true);
  assert.equal(seen[1].opts.headers.Authorization, undefined);

  // Malicious server redirect blocked
  const maliciousRes = await submitAgentDecision({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() {
        return { redirectUrl: 'https://evil.example/steal?code=x' };
      },
    }),
    endpointUrl,
    oauthRequest: request,
    decision: 'approve',
    idToken: 'mock_tok',
  });
  assert.equal(maliciousRes.ok, false);
  assert.equal(maliciousRes.code, 'invalid_callback_redirect');

  // Known backend error codes mapped cleanly
  for (const code of [
    'email_not_verified',
    'recent_login_required',
    'invalid_client',
    'invalid_redirect_uri',
    'invalid_scope',
    'invalid_request',
    'unauthenticated',
    'rate_limit_exceeded',
  ]) {
    const mapped = mapApproveApiError(400, { error: code, error_description: 'internal' });
    assert.equal(mapped.code, code === 'rate_limit_exceeded' ? 'rate_limited' : code);
    assert.equal(mapped.message.includes('internal'), false);
  }
});
