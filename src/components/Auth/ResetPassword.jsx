import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { useAuth } from '../../contexts/AuthContext';
import { toast } from 'react-toastify';
import { Lock, Eye, EyeOff, Loader2, ShieldCheck, ArrowLeft } from 'lucide-react';
import {
  extractResetCodeFromParams,
  isRecoverableResetCodeError,
} from '../../utils/passwordReset';

function ResetPasswordForm({ searchParams }) {
  const parsedLink = extractResetCodeFromParams(searchParams);
  const urlCode = parsedLink.code;
  const urlEmail = searchParams.get('email') || '';

  const [manualCode, setManualCode] = useState(urlCode);
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(parsedLink.error || '');
  const [errorCode, setErrorCode] = useState(
    parsedLink.isInvalidMode ? 'validation/missing-code' : ''
  );

  const { completePasswordReset } = useAuth();
  const navigate = useNavigate();

  function validate() {
    setError('');
    setErrorCode('');
    const targetCode = (urlCode || manualCode).trim();

    if (!targetCode || targetCode === 'null' || targetCode === 'code') {
      setError('A valid reset code from your password reset email is required');
      setErrorCode('validation/missing-code');
      return false;
    }
    if (!newPassword) {
      setError('New password is required');
      setErrorCode('validation/missing-password');
      return false;
    }
    if (newPassword.length < 6) {
      setError('Password must be at least 6 characters');
      setErrorCode('validation/weak-password');
      return false;
    }
    if (newPassword !== confirmPassword) {
      setError('Passwords do not match');
      setErrorCode('validation/password-mismatch');
      return false;
    }
    return true;
  }

  async function handleSubmit(e) {
    e.preventDefault();
    if (!validate()) return;

    const targetCode = (urlCode || manualCode).trim();

    setLoading(true);
    try {
      await completePasswordReset(urlEmail, targetCode, newPassword);
      toast.success('Password changed successfully! Please log in.');
      navigate('/login');
    } catch (err) {
      setError(err.message || 'Could not reset your password. Please request a new reset link.');
      setErrorCode(err?.code || '');
    } finally {
      setLoading(false);
    }
  }

  const isAutoLink = Boolean(urlCode && !parsedLink.isInvalidMode);
  const showRecoveryLink = !parsedLink.isInvalidMode && isRecoverableResetCodeError(errorCode);

  return (
    <div id="reset-password-page" className="gradient-mesh min-h-screen flex items-center justify-center px-4 py-12">
      <div className="animate-fade-in-up w-full max-w-md glass-card rounded-2xl p-8 sm:p-10 shadow-2xl border border-white/20 dark:border-white/10">
        {/* Header */}
        <div className="text-center mb-8">
          <div className="inline-flex items-center justify-center w-14 h-14 rounded-xl mb-4 shadow-lg bg-gradient-to-br from-indigo-500 to-pink-500 text-white">
            <ShieldCheck className="w-7 h-7" />
          </div>
          <h1 className="font-heading text-3xl font-bold bg-gradient-to-r from-indigo-500 to-pink-500 bg-clip-text text-transparent">
            Set New Password
          </h1>
          <p className="font-body text-xs text-gray-500 dark:text-gray-400 mt-2 leading-relaxed">
            {isAutoLink
              ? urlEmail
                ? `Verifying account: ${urlEmail}`
                : 'Choose a new password for your EventFlow account'
              : 'Open the link sent to your email, or paste the reset code (oobCode) below'}
          </p>
        </div>

        {parsedLink.isInvalidMode && (
          <div className="mb-6 p-4 rounded-xl bg-red-500/10 border border-red-500/30 text-xs text-red-600 dark:text-red-300 text-center space-y-2">
            <p>{parsedLink.error}</p>
            <Link
              to="/forgot-password"
              className="inline-block font-semibold text-indigo-500 hover:text-indigo-600 dark:text-indigo-400 hover:underline"
            >
              Request a new password reset email
            </Link>
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4" noValidate>
          {!isAutoLink && (
            <div>
              <label htmlFor="reset-manual-code" className="label-text">
                Reset Code (from email link)
              </label>
              <input
                id="reset-manual-code"
                type="text"
                required
                className="input-field font-mono text-sm text-indigo-500"
                placeholder="Paste oobCode from your reset email link"
                value={manualCode}
                onChange={(e) => {
                  setManualCode(e.target.value);
                  if (error) {
                    setError('');
                    setErrorCode('');
                  }
                }}
              />
            </div>
          )}

          <div>
            <label htmlFor="reset-new-password" className="label-text">
              New Password
            </label>
            <div className="relative">
              <Lock className="absolute left-3 top-1/2 -translate-y-1/2 w-5 h-5 text-gray-400 pointer-events-none" />
              <input
                id="reset-new-password"
                type={showPassword ? 'text' : 'password'}
                required
                className="input-field pl-11 pr-11"
                placeholder="Min. 6 characters"
                value={newPassword}
                onChange={(e) => {
                  setNewPassword(e.target.value);
                  if (error) {
                    setError('');
                    setErrorCode('');
                  }
                }}
              />
              <button
                type="button"
                onClick={() => setShowPassword((prev) => !prev)}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 transition-colors"
              >
                {showPassword ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
              </button>
            </div>
          </div>

          <div>
            <label htmlFor="reset-confirm-password" className="label-text">
              Confirm New Password
            </label>
            <div className="relative">
              <Lock className="absolute left-3 top-1/2 -translate-y-1/2 w-5 h-5 text-gray-400 pointer-events-none" />
              <input
                id="reset-confirm-password"
                type={showPassword ? 'text' : 'password'}
                required
                className="input-field pl-11 pr-11"
                placeholder="••••••••"
                value={confirmPassword}
                onChange={(e) => {
                  setConfirmPassword(e.target.value);
                  if (error) {
                    setError('');
                    setErrorCode('');
                  }
                }}
              />
            </div>
            {error && (
              <div className="mt-2 text-center space-y-1.5">
                <p className="text-red-500 text-xs font-medium">{error}</p>
                {showRecoveryLink && (
                  <Link
                    to="/forgot-password"
                    className="inline-block text-xs font-semibold text-indigo-500 hover:text-indigo-600 dark:text-indigo-400 hover:underline"
                  >
                    Request a new password reset email
                  </Link>
                )}
              </div>
            )}
          </div>

          <button
            type="submit"
            disabled={loading}
            className="btn-primary w-full flex items-center justify-center gap-2 min-h-[48px] mt-2"
          >
            {loading ? (
              <>
                <Loader2 className="w-5 h-5 animate-spin" />
                Updating Password…
              </>
            ) : (
              'Save New Password'
            )}
          </button>
        </form>

        {/* Footer link */}
        <div className="text-center mt-8 pt-4 border-t border-surface-200/40 dark:border-surface-700/40">
          <Link
            to="/login"
            className="inline-flex items-center gap-1.5 text-xs font-semibold text-surface-500 hover:text-surface-800 dark:text-surface-400 dark:hover:text-surface-200 transition-colors no-underline"
          >
            <ArrowLeft className="w-4 h-4" />
            Back to Sign In
          </Link>
        </div>
      </div>
    </div>
  );
}

export default function ResetPassword() {
  const [searchParams] = useSearchParams();
  // Key by URL query string so changing oobCode/mode while mounted cleanly re-parses and resets state.
  return <ResetPasswordForm key={searchParams.toString()} searchParams={searchParams} />;
}
