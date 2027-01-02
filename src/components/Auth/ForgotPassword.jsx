import { useState } from 'react';
import { Link } from 'react-router';
import { useAuth } from '../../contexts/AuthContext';
import { toast } from 'react-toastify';
import { Mail, Loader2, KeyRound, CheckCircle2, ArrowLeft, Send } from 'lucide-react';
import { validateResetEmail } from '../../utils/passwordReset';

export default function ForgotPassword() {
  const [email, setEmail] = useState('');
  const [loading, setLoading] = useState(false);
  const [emailSent, setEmailSent] = useState(false);
  const [sentToEmail, setSentToEmail] = useState('');
  const [error, setError] = useState('');

  const { sendPasswordResetLink } = useAuth();

  async function handleSubmit(e) {
    e.preventDefault();
    setError('');

    const validation = validateResetEmail(email);
    if (!validation.valid) {
      setError(validation.error);
      return;
    }

    setLoading(true);
    try {
      const result = await sendPasswordResetLink(validation.email);
      setSentToEmail(result.email || validation.email);
      setEmailSent(true);
      toast.success('If an account exists, a password reset link has been sent.');
    } catch (err) {
      setError(err.message || 'Unable to send password reset email right now. Please try again.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <div id="forgot-password-page" className="gradient-mesh min-h-screen flex items-center justify-center px-4 py-12">
      <div className="animate-fade-in-up w-full max-w-md glass-card rounded-2xl p-8 sm:p-10 shadow-2xl border border-white/20 dark:border-white/10">
        {/* Header */}
        <div className="text-center mb-8">
          <div className="inline-flex items-center justify-center w-14 h-14 rounded-xl bg-gradient-to-br from-indigo-500 to-pink-500 mb-4 shadow-lg">
            {emailSent ? <CheckCircle2 className="w-7 h-7 text-white" /> : <KeyRound className="w-7 h-7 text-white" />}
          </div>
          <h1 className="font-heading text-3xl font-bold bg-gradient-to-r from-indigo-500 to-pink-500 bg-clip-text text-transparent">
            {emailSent ? 'Check Your Email' : 'Forgot Password'}
          </h1>
          <p className="font-body text-sm text-gray-500 dark:text-gray-400 mt-1">
            {emailSent
              ? `If an account exists for ${sentToEmail || email}, we sent a reset link`
              : 'Enter your registered email to receive a password reset link'}
          </p>
        </div>

        {/* State A: Input Email */}
        {!emailSent ? (
          <form onSubmit={handleSubmit} className="space-y-5" noValidate>
            <div>
              <label htmlFor="forgot-email" className="label-text">
                Registered Email Address
              </label>
              <div className="relative">
                <Mail className="absolute left-3.5 top-1/2 -translate-y-1/2 w-5 h-5 text-gray-400 pointer-events-none" />
                <input
                  id="forgot-email"
                  type="email"
                  required
                  className="input-field pl-11"
                  placeholder="you@example.com"
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value);
                    if (error) setError('');
                  }}
                />
              </div>
              {error && <p className="text-red-500 text-xs mt-1.5 font-medium">{error}</p>}
            </div>

            <button
              type="submit"
              disabled={loading}
              className="btn-primary w-full flex items-center justify-center gap-2 min-h-[48px]"
            >
              {loading ? (
                <>
                  <Loader2 className="w-5 h-5 animate-spin" />
                  Sending Reset Link…
                </>
              ) : (
                <>
                  <Send className="w-4 h-4" />
                  Send Reset Link
                </>
              )}
            </button>
          </form>
        ) : (
          /* State B: Email Sent Confirmation */
          <div className="space-y-5 text-center">
            <div className="p-4 rounded-xl bg-indigo-500/10 border border-indigo-500/20 text-xs text-indigo-600 dark:text-indigo-300 font-medium leading-relaxed">
              If an account exists for <b>{sentToEmail || email}</b>, a secure password reset link has been sent.
              <br /><br />
              Please check your email inbox (and spam folder) and click the reset link to choose your new password.
            </div>

            <button
              type="button"
              onClick={() => {
                setEmailSent(false);
                setSentToEmail('');
                setError('');
              }}
              className="btn-secondary w-full text-xs font-semibold py-3"
            >
              Send Another Reset Link
            </button>
          </div>
        )}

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
