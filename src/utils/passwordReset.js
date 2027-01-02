// Pure password-reset validation, URL parsing, and Firebase error-mapping helpers.
// Zero Firebase SDK imports at module load so this module can be unit-tested in Node.

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeEmail(email) {
  return typeof email === 'string' ? email.trim() : '';
}

export function validateResetEmail(rawEmail) {
  const email = normalizeEmail(rawEmail);
  if (!email) {
    return { valid: false, email: '', error: 'Please enter your registered email address.' };
  }
  if (!EMAIL_RE.test(email)) {
    return { valid: false, email, error: 'Please enter a valid registered email address.' };
  }
  return { valid: true, email, error: '' };
}

export function extractResetCodeFromParams(searchParams) {
  const mode = (searchParams?.get?.('mode') || '').trim();
  const oobCode = (searchParams?.get?.('oobCode') || '').trim();
  const legacyToken = (searchParams?.get?.('token') || '').trim();

  // Detect the literal preview placeholder shown in Firebase Console email templates.
  const isPlaceholder =
    mode === 'action' ||
    oobCode === 'code' ||
    legacyToken === 'null' ||
    legacyToken === 'code';

  if (isPlaceholder) {
    return {
      code: '',
      mode,
      isInvalidMode: true,
      isPlaceholder: true,
      error:
        'This password reset link is incomplete or a template placeholder. Please request a fresh reset email.',
    };
  }

  if (mode && mode !== 'resetPassword') {
    return {
      code: '',
      mode,
      isInvalidMode: true,
      isPlaceholder: false,
      error: 'This link is not a valid password reset link. Please request a new reset email.',
    };
  }

  const code = oobCode || legacyToken;
  return {
    code,
    mode,
    isInvalidMode: false,
    isPlaceholder: false,
    error: '',
  };
}

export function mapPasswordResetError(err, stage = 'request') {
  const code = err?.code || '';
  switch (code) {
    case 'auth/invalid-email':
    case 'auth/missing-email':
      return 'Please enter a valid registered email address.';
    case 'auth/too-many-requests':
      return 'Too many requests. Please wait a few minutes before trying again.';
    case 'auth/network-request-failed':
      return 'Network error. Please check your connection and try again.';
    case 'auth/expired-action-code':
      return 'This password reset link has expired. Please request a new one.';
    case 'auth/invalid-action-code':
      return 'This password reset link is invalid or has already been used. Please request a new one.';
    case 'auth/weak-password':
      return 'Password must be at least 6 characters long.';
    case 'auth/user-disabled':
      return 'This account has been disabled. Please contact support.';
    case 'auth/user-not-found':
      if (stage === 'request') {
        return 'If an account exists for that email address, a password reset link has been sent.';
      }
      return 'We could not find an account matching this reset link.';
    default:
      if (stage === 'confirm') {
        return 'Could not reset your password. Please request a new reset link and try again.';
      }
      return 'Unable to send password reset email right now. Please try again.';
  }
}

export async function requestPasswordReset(sendResetEmailFn, rawEmail) {
  const validation = validateResetEmail(rawEmail);
  if (!validation.valid) {
    const err = new Error(validation.error);
    err.code = 'validation/invalid-email';
    throw err;
  }

  try {
    await sendResetEmailFn(validation.email);
    return { sent: true, email: validation.email };
  } catch (err) {
    // Avoid disclosing whether an email address is registered if enumeration protection is off.
    if (err?.code === 'auth/user-not-found') {
      return { sent: true, email: validation.email };
    }
    const mapped = new Error(mapPasswordResetError(err, 'request'));
    mapped.code = err?.code || 'unknown';
    throw mapped;
  }
}

const RECOVERABLE_RESET_CODES = new Set([
  'auth/expired-action-code',
  'auth/invalid-action-code',
  'auth/user-disabled',
  'auth/user-not-found',
  'validation/missing-code',
]);

export function isRecoverableResetCodeError(code) {
  return typeof code === 'string' && RECOVERABLE_RESET_CODES.has(code);
}

export async function performPasswordReset(
  verifyCodeFn,
  confirmResetFn,
  rawCode,
  newPassword,
  confirmPassword
) {
  const code = typeof rawCode === 'string' ? rawCode.trim() : '';
  if (!code || code === 'null' || code === 'code') {
    const err = new Error('A valid reset code from your Firebase password reset email is required.');
    err.code = 'validation/missing-code';
    throw err;
  }
  if (!newPassword) {
    const err = new Error('New password is required.');
    err.code = 'validation/missing-password';
    throw err;
  }
  if (newPassword.length < 6) {
    const err = new Error('Password must be at least 6 characters.');
    err.code = 'validation/weak-password';
    throw err;
  }
  if (confirmPassword !== undefined && newPassword !== confirmPassword) {
    const err = new Error('Passwords do not match.');
    err.code = 'validation/password-mismatch';
    throw err;
  }

  try {
    await verifyCodeFn(code);
    await confirmResetFn(code, newPassword);
    return { reset: true };
  } catch (err) {
    const mapped = new Error(mapPasswordResetError(err, 'confirm'));
    mapped.code = err?.code || 'unknown';
    throw mapped;
  }
}
