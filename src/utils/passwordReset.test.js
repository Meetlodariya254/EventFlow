import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateResetEmail,
  extractResetCodeFromParams,
  isRecoverableResetCodeError,
  mapPasswordResetError,
  requestPasswordReset,
  performPasswordReset,
} from './passwordReset.js';

test('validateResetEmail validates and trims emails', () => {
  assert.deepEqual(validateResetEmail('  user@example.com  '), {
    valid: true,
    email: 'user@example.com',
    error: '',
  });
  assert.equal(validateResetEmail('').valid, false);
  assert.equal(validateResetEmail('not-an-email').valid, false);
});

test('extractResetCodeFromParams accepts real Firebase oobCode and rejects placeholder/invalid mode', () => {
  const realParams = new URLSearchParams('mode=resetPassword&oobCode=AbCdEfGhIjKlMnOpQrStUvWxYz123456');
  assert.deepEqual(extractResetCodeFromParams(realParams), {
    code: 'AbCdEfGhIjKlMnOpQrStUvWxYz123456',
    mode: 'resetPassword',
    isInvalidMode: false,
    isPlaceholder: false,
    error: '',
  });

  const placeholderParams = new URLSearchParams('mode=action&oobCode=code');
  const placeholder = extractResetCodeFromParams(placeholderParams);
  assert.equal(placeholder.isInvalidMode, true);
  assert.equal(placeholder.isPlaceholder, true);
  assert.equal(placeholder.code, '');

  const wrongModeParams = new URLSearchParams('mode=verifyEmail&oobCode=real-looking-code');
  assert.equal(extractResetCodeFromParams(wrongModeParams).isInvalidMode, true);

  const nullLegacyParams = new URLSearchParams('token=null&email=user@example.com');
  assert.equal(extractResetCodeFromParams(nullLegacyParams).isPlaceholder, true);
});

test('requestPasswordReset sends normalized email through Firebase callback', async () => {
  const calls = [];
  const res = await requestPasswordReset(async (email) => {
    calls.push(email);
  }, '  User@Example.com  ');

  assert.deepEqual(res, { sent: true, email: 'User@Example.com' });
  assert.deepEqual(calls, ['User@Example.com']);
});

test('requestPasswordReset rejects invalid email without invoking Firebase', async () => {
  let called = false;
  await assert.rejects(
    () =>
      requestPasswordReset(async () => {
        called = true;
      }, 'invalid-email'),
    (err) => err.code === 'validation/invalid-email'
  );
  assert.equal(called, false);
});

test('requestPasswordReset treats auth/user-not-found neutrally and maps other Firebase errors', async () => {
  const res = await requestPasswordReset(async () => {
    const err = new Error('User not found');
    err.code = 'auth/user-not-found';
    throw err;
  }, 'nobody@example.com');
  assert.deepEqual(res, { sent: true, email: 'nobody@example.com' });

  await assert.rejects(
    () =>
      requestPasswordReset(async () => {
        const err = new Error('Too many requests');
        err.code = 'auth/too-many-requests';
        throw err;
      }, 'user@example.com'),
    (err) =>
      err.code === 'auth/too-many-requests' &&
      err.message.includes('Too many requests')
  );

  await assert.rejects(
    () =>
      requestPasswordReset(async () => {
        const err = new Error('Network error');
        err.code = 'auth/network-request-failed';
        throw err;
      }, 'user@example.com'),
    (err) => err.code === 'auth/network-request-failed'
  );
});

test('performPasswordReset verifies real oobCode before confirming new password', async () => {
  const order = [];
  const res = await performPasswordReset(
    async (code) => order.push(['verify', code]),
    async (code, pw) => order.push(['confirm', code, pw]),
    '  REAL_OOB_CODE_1234567890  ',
    'NewPass123!',
    'NewPass123!'
  );
  assert.deepEqual(res, { reset: true });
  assert.deepEqual(order, [
    ['verify', 'REAL_OOB_CODE_1234567890'],
    ['confirm', 'REAL_OOB_CODE_1234567890', 'NewPass123!'],
  ]);
});

test('performPasswordReset rejects fake/placeholder codes and maps Firebase confirm errors', async () => {
  await assert.rejects(
    () => performPasswordReset(async () => {}, async () => {}, 'code', 'NewPass123!', 'NewPass123!'),
    (err) => err.code === 'validation/missing-code'
  );
  await assert.rejects(
    () => performPasswordReset(async () => {}, async () => {}, 'null', 'NewPass123!', 'NewPass123!'),
    (err) => err.code === 'validation/missing-code'
  );
  await assert.rejects(
    () => performPasswordReset(async () => {}, async () => {}, 'REAL_CODE', 'short', 'short'),
    (err) => err.code === 'validation/weak-password'
  );
  await assert.rejects(
    () => performPasswordReset(async () => {}, async () => {}, 'REAL_CODE', 'NewPass123!', 'Other123!'),
    (err) => err.code === 'validation/password-mismatch'
  );
  await assert.rejects(
    () =>
      performPasswordReset(
        async () => {
          const err = new Error('Expired');
          err.code = 'auth/expired-action-code';
          throw err;
        },
        async () => {},
        'EXPIRED_CODE',
        'NewPass123!',
        'NewPass123!'
      ),
    (err) =>
      err.code === 'auth/expired-action-code' &&
      err.message.includes('expired')
  );
  assert.ok(mapPasswordResetError({ code: 'auth/invalid-action-code' }, 'confirm').includes('invalid'));
});

test('isRecoverableResetCodeError identifies expired/invalid/missing reset code errors only', () => {
  assert.equal(isRecoverableResetCodeError('auth/expired-action-code'), true);
  assert.equal(isRecoverableResetCodeError('auth/invalid-action-code'), true);
  assert.equal(isRecoverableResetCodeError('auth/user-disabled'), true);
  assert.equal(isRecoverableResetCodeError('auth/user-not-found'), true);
  assert.equal(isRecoverableResetCodeError('validation/missing-code'), true);

  assert.equal(isRecoverableResetCodeError('validation/weak-password'), false);
  assert.equal(isRecoverableResetCodeError('validation/password-mismatch'), false);
  assert.equal(isRecoverableResetCodeError('auth/network-request-failed'), false);
  assert.equal(isRecoverableResetCodeError(''), false);
  assert.equal(isRecoverableResetCodeError(null), false);
});
