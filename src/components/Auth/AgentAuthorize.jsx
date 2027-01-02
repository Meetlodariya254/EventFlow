import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router';
import {
  EmailAuthProvider,
  reauthenticateWithCredential,
  reload,
  sendEmailVerification,
} from 'firebase/auth';
import {
  AlertTriangle,
  Bell,
  CalendarCheck,
  CheckCircle2,
  Eye,
  EyeOff,
  Loader2,
  Lock,
  LogOut,
  Mail,
  ShieldCheck,
  User,
  XCircle,
} from 'lucide-react';
import { useAuth } from '../../contexts/AuthContext';
import { auth } from '../../firebase/config';
import LoadingSpinner from '../UI/LoadingSpinner';
import {
  AGENT_CAPABILITY_DENIALS,
  SCOPE_DETAILS,
  buildApproveEndpointUrl,
  parseAndValidateAuthorizeQuery,
  submitAgentDecision,
} from '../../utils/agentOAuth';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const RESEND_COOLDOWN_SECONDS = 60;

export default function AgentAuthorize() {
  const location = useLocation();
  const { user, loading: authLoading, logIn, signUp, logOut } = useAuth();

  // Keep the validated OAuth request strictly in component memory (never browser storage).
  const parsedRequest = useMemo(
    () => parseAndValidateAuthorizeQuery(location.search),
    [location.search]
  );
  const oauthRequest = parsedRequest.request;
  const approveEndpointUrl = useMemo(
    () => buildApproveEndpointUrl(auth?.app?.options?.projectId),
    []
  );

  const [authTab, setAuthTab] = useState('login'); // 'login' | 'signup'
  const [needsReauth, setNeedsReauth] = useState(false);
  const [verificationNotice, setVerificationNotice] = useState('');
  const [resendCooldown, setResendCooldown] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  // Login form state
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [showLoginPassword, setShowLoginPassword] = useState(false);

  // Signup form state
  const [signupName, setSignupName] = useState('');
  const [signupEmail, setSignupEmail] = useState('');
  const [signupPassword, setSignupPassword] = useState('');
  const [signupConfirm, setSignupConfirm] = useState('');
  const [showSignupPassword, setShowSignupPassword] = useState(false);

  // Reauthentication form state
  const [reauthPassword, setReauthPassword] = useState('');
  const [showReauthPassword, setShowReauthPassword] = useState(false);

  // Authoritative verification flag refreshed from Firebase Auth user object
  const [verifiedEmailFlag, setVerifiedEmailFlag] = useState(false);
  const reauthRetryUsedRef = useRef(false);

  useEffect(() => {
    if (resendCooldown <= 0) return undefined;
    const timer = setTimeout(() => {
      setResendCooldown((prev) => Math.max(0, prev - 1));
    }, 1000);
    return () => clearTimeout(timer);
  }, [resendCooldown]);

  const currentFirebaseUser = auth.currentUser;
  const isEmailVerified = Boolean(
    currentFirebaseUser && (currentFirebaseUser.emailVerified || verifiedEmailFlag)
  );
  const hasPasswordProvider = Boolean(
    currentFirebaseUser?.providerData?.some((p) => p?.providerId === 'password')
  );

  function clearPasswords() {
    setLoginPassword('');
    setSignupPassword('');
    setSignupConfirm('');
    setReauthPassword('');
  }

  async function handleDeny() {
    if (!oauthRequest) return;
    setError('');
    setSubmitting(true);
    try {
      const result = await submitAgentDecision({
        endpointUrl: approveEndpointUrl,
        oauthRequest,
        decision: 'deny',
      });
      if (!result.ok) {
        setError(result.message);
        return;
      }
      window.location.assign(result.redirectUrl);
    } finally {
      setSubmitting(false);
    }
  }

  async function handleInlineLogin(e) {
    e.preventDefault();
    setError('');
    setVerificationNotice('');

    const normalizedEmail = loginEmail.trim();
    if (!EMAIL_RE.test(normalizedEmail)) {
      setError('Please enter a valid email address.');
      return;
    }
    if (!loginPassword) {
      setError('Password is required.');
      return;
    }

    setSubmitting(true);
    try {
      await logIn(normalizedEmail, loginPassword);
      setVerifiedEmailFlag(Boolean(auth.currentUser?.emailVerified));
      setNeedsReauth(false);
      reauthRetryUsedRef.current = false;
    } catch {
      setError('Sign in failed. Please check your email and password and try again.');
    } finally {
      setLoginPassword('');
      setSubmitting(false);
    }
  }

  async function handleInlineSignup(e) {
    e.preventDefault();
    setError('');
    setVerificationNotice('');

    const trimmedName = signupName.trim();
    const normalizedEmail = signupEmail.trim();
    if (!trimmedName) {
      setError('Display name is required.');
      return;
    }
    if (!EMAIL_RE.test(normalizedEmail)) {
      setError('Please enter a valid email address.');
      return;
    }
    if (!signupPassword || signupPassword.length < 6) {
      setError('Password must be at least 6 characters.');
      return;
    }
    if (signupPassword !== signupConfirm) {
      setError('Passwords do not match.');
      return;
    }

    setSubmitting(true);
    try {
      await signUp(normalizedEmail, signupPassword, trimmedName);
      setVerifiedEmailFlag(false);
      setNeedsReauth(false);
      reauthRetryUsedRef.current = false;

      if (auth.currentUser) {
        try {
          await sendEmailVerification(auth.currentUser);
          setResendCooldown(RESEND_COOLDOWN_SECONDS);
          setVerificationNotice('A verification link has been sent to your email address.');
        } catch {
          setVerificationNotice(
            'Account created. We could not send the verification email automatically — please click Resend.'
          );
        }
      }
    } catch {
      setError('Could not create your account. Please verify your details and try again.');
    } finally {
      setSignupPassword('');
      setSignupConfirm('');
      setSubmitting(false);
    }
  }

  async function handleResendVerification() {
    if (!auth.currentUser || resendCooldown > 0) return;
    setError('');
    setSubmitting(true);
    try {
      await sendEmailVerification(auth.currentUser);
      setResendCooldown(RESEND_COOLDOWN_SECONDS);
      setVerificationNotice('Verification email sent. Please check your inbox and spam folder.');
    } catch {
      setError('Unable to send verification email right now. Please try again shortly.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleRefreshVerification() {
    if (!auth.currentUser) {
      setError('Please sign in again to check your verification status.');
      return;
    }
    setError('');
    setSubmitting(true);
    try {
      await reload(auth.currentUser);
      if (auth.currentUser.emailVerified) {
        await auth.currentUser.getIdToken(true);
        setVerifiedEmailFlag(true);
        setVerificationNotice('');
      } else {
        setVerifiedEmailFlag(false);
        setVerificationNotice('Your email is not verified yet. Please click the link in your email and try again.');
      }
    } catch {
      setError('Could not refresh your email verification status. Please try again.');
    } finally {
      setSubmitting(false);
    }
  }

  async function submitApprovalWithCurrentUser({ isReauthRetry = false } = {}) {
    const activeUser = auth.currentUser;
    if (!activeUser) {
      setError('Please sign in to approve this authorization request.');
      return;
    }
    if (!activeUser.emailVerified) {
      setVerifiedEmailFlag(false);
      setError('Please verify your email address before authorizing this AI Agent.');
      return;
    }

    const tokenHolder = { value: await activeUser.getIdToken(true) };
    let result;
    try {
      result = await submitAgentDecision({
        endpointUrl: approveEndpointUrl,
        oauthRequest,
        decision: 'approve',
        idToken: tokenHolder.value,
      });
    } finally {
      tokenHolder.value = null;
    }

    if (result.ok) {
      window.location.assign(result.redirectUrl);
      return;
    }

    if (result.code === 'email_not_verified') {
      setVerifiedEmailFlag(false);
      setError(result.message);
      return;
    }

    if (result.code === 'recent_login_required') {
      if (isReauthRetry) {
        setNeedsReauth(false);
        setError('Recent authentication could not be verified. Please sign in again and restart authorization.');
        return;
      }
      reauthRetryUsedRef.current = false;
      setNeedsReauth(true);
      setError(result.message);
      return;
    }

    setError(result.message);
  }

  async function handleApprove() {
    if (!oauthRequest) return;
    setError('');
    setSubmitting(true);
    try {
      await submitApprovalWithCurrentUser({ isReauthRetry: false });
    } catch {
      setError('Could not complete authorization right now. Please try again.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleReauthenticate(e) {
    e.preventDefault();
    const activeUser = auth.currentUser;
    if (!activeUser || !activeUser.email) {
      setError('Please sign in again to continue.');
      return;
    }
    if (!hasPasswordProvider) {
      setError('Password reauthentication is unavailable for this account provider. Please switch accounts.');
      return;
    }
    if (!reauthPassword) {
      setError('Please enter your current password.');
      return;
    }
    if (reauthRetryUsedRef.current) {
      setError('Please restart authorization from your local AI Agent.');
      return;
    }

    setError('');
    setSubmitting(true);
    try {
      const credential = EmailAuthProvider.credential(activeUser.email, reauthPassword);
      setReauthPassword('');
      await reauthenticateWithCredential(activeUser, credential);
      reauthRetryUsedRef.current = true;
      setNeedsReauth(false);
      await submitApprovalWithCurrentUser({ isReauthRetry: true });
    } catch {
      setError('Password verification failed. Please check your password and try again.');
    } finally {
      setReauthPassword('');
      setSubmitting(false);
    }
  }

  async function handleSwitchAccount() {
    setError('');
    setVerificationNotice('');
    setNeedsReauth(false);
    setVerifiedEmailFlag(false);
    reauthRetryUsedRef.current = false;
    clearPasswords();
    setSubmitting(true);
    try {
      await logOut();
      setAuthTab('login');
    } catch {
      setError('Could not sign out right now. Please try again.');
    } finally {
      setSubmitting(false);
    }
  }

  if (authLoading) {
    return <LoadingSpinner fullPage text="Loading authorization request..." />;
  }

  if (!parsedRequest.valid || !oauthRequest) {
    return (
      <div
        id="agent-authorize-invalid"
        className="gradient-mesh min-h-screen flex items-center justify-center px-4 py-12"
      >
        <div className="w-full max-w-md glass-card rounded-2xl p-8 shadow-2xl border border-white/20 dark:border-white/10 text-center space-y-4">
          <div className="inline-flex items-center justify-center w-14 h-14 rounded-xl bg-red-500/15 text-red-500 mx-auto">
            <XCircle className="w-8 h-8" />
          </div>
          <h1 className="font-heading text-2xl font-bold text-surface-900 dark:text-white">
            Invalid Authorization Request
          </h1>
          <p className="text-sm text-surface-600 dark:text-surface-300 leading-relaxed">
            {parsedRequest.error}
          </p>
        </div>
      </div>
    );
  }

  const requestedScopeCards = oauthRequest.scopes.map((scope) => SCOPE_DETAILS[scope]).filter(Boolean);
  const activeAccountEmail = currentFirebaseUser?.email || user?.email || '';

  return (
    <div
      id="agent-authorize-page"
      className="gradient-mesh min-h-screen flex items-center justify-center px-4 py-10"
    >
      <div className="w-full max-w-lg glass-card rounded-2xl p-6 sm:p-8 shadow-2xl border border-white/20 dark:border-white/10 space-y-6">
        {/* Header */}
        <div className="text-center space-y-2">
          <div className="inline-flex items-center justify-center w-14 h-14 rounded-xl bg-gradient-to-br from-indigo-500 to-pink-500 shadow-lg text-white">
            <ShieldCheck className="w-7 h-7" />
          </div>
          <h1 className="font-heading text-2xl sm:text-3xl font-bold text-surface-900 dark:text-white">
            EventFlow Local AI Agent
          </h1>
          <p className="text-sm text-surface-600 dark:text-surface-300 leading-relaxed">
            This application is requesting permission to access selected information from your EventFlow account.
          </p>
        </div>

        {/* Permissions Summary */}
        <div className="space-y-3 rounded-xl bg-surface-50/80 dark:bg-surface-900/50 border border-surface-200 dark:border-surface-700 p-4">
          <p className="text-xs font-bold uppercase tracking-wider text-surface-500 dark:text-surface-400">
            Requested Permissions (Read-Only)
          </p>
          <ul className="space-y-3">
            {requestedScopeCards.map((item) => (
              <li key={item.scope} className="flex items-start gap-3">
                {item.scope === 'events:read' ? (
                  <CalendarCheck className="w-5 h-5 text-indigo-500 shrink-0 mt-0.5" />
                ) : (
                  <Bell className="w-5 h-5 text-indigo-500 shrink-0 mt-0.5" />
                )}
                <div>
                  <p className="text-sm font-semibold text-surface-900 dark:text-white">
                    {item.title}{' '}
                    <code className="text-xs font-mono text-indigo-600 dark:text-indigo-400 bg-indigo-50 dark:bg-indigo-900/30 px-1.5 py-0.5 rounded">
                      {item.scope}
                    </code>
                  </p>
                  <p className="text-xs text-surface-600 dark:text-surface-400 mt-0.5">
                    {item.description}
                  </p>
                </div>
              </li>
            ))}
          </ul>

          <div className="pt-3 border-t border-surface-200 dark:border-surface-700">
            <p className="text-xs font-semibold text-surface-700 dark:text-surface-300 mb-1.5">
              What this agent cannot do:
            </p>
            <ul className="grid grid-cols-1 sm:grid-cols-2 gap-1 text-xs text-surface-600 dark:text-surface-400">
              {AGENT_CAPABILITY_DENIALS.map((text) => (
                <li key={text} className="flex items-start gap-1.5">
                  <span aria-hidden="true" className="text-red-500 font-bold">×</span>
                  <span>{text}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>

        {/* Safe error alert */}
        {error && (
          <div
            role="alert"
            className="flex items-start gap-2.5 p-3 rounded-xl bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 text-xs text-red-700 dark:text-red-300"
          >
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        )}

        {/* Active account header when authenticated */}
        {user && activeAccountEmail && (
          <div className="flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-xl bg-surface-100/80 dark:bg-surface-800/70 border border-surface-200 dark:border-surface-700">
            <div className="min-w-0">
              <p className="text-[11px] text-surface-500 dark:text-surface-400">Signed in as</p>
              <p className="text-sm font-medium text-surface-900 dark:text-white truncate">
                {activeAccountEmail}
              </p>
            </div>
            <button
              type="button"
              onClick={handleSwitchAccount}
              disabled={submitting}
              className="btn-secondary text-xs px-3 py-1.5 min-h-[36px] inline-flex items-center gap-1.5 shrink-0"
            >
              <LogOut className="w-3.5 h-3.5" />
              Switch Account
            </button>
          </div>
        )}

        {/* State 1: Unauthenticated — Inline Login / Signup */}
        {!user && (
          <div className="space-y-4">
            <div className="flex border-b border-surface-200 dark:border-surface-700">
              <button
                type="button"
                onClick={() => {
                  setAuthTab('login');
                  setError('');
                  clearPasswords();
                }}
                className={`flex-1 py-2.5 text-sm font-semibold border-b-2 transition-colors ${
                  authTab === 'login'
                    ? 'border-indigo-500 text-indigo-600 dark:text-indigo-400'
                    : 'border-transparent text-surface-500 hover:text-surface-700 dark:text-surface-400'
                }`}
              >
                Sign In
              </button>
              <button
                type="button"
                onClick={() => {
                  setAuthTab('signup');
                  setError('');
                  clearPasswords();
                }}
                className={`flex-1 py-2.5 text-sm font-semibold border-b-2 transition-colors ${
                  authTab === 'signup'
                    ? 'border-indigo-500 text-indigo-600 dark:text-indigo-400'
                    : 'border-transparent text-surface-500 hover:text-surface-700 dark:text-surface-400'
                }`}
              >
                Create Account
              </button>
            </div>

            {authTab === 'login' ? (
              <form onSubmit={handleInlineLogin} className="space-y-4" noValidate>
                <div>
                  <label htmlFor="agent-login-email" className="label-text">Email</label>
                  <div className="relative">
                    <Mail className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-surface-400 pointer-events-none" />
                    <input
                      id="agent-login-email"
                      type="email"
                      autoComplete="email"
                      required
                      className="input-field pl-10"
                      placeholder="you@example.com"
                      value={loginEmail}
                      onChange={(e) => setLoginEmail(e.target.value)}
                    />
                  </div>
                </div>
                <div>
                  <div className="flex items-center justify-between">
                    <label htmlFor="agent-login-password" className="label-text mb-0">Password</label>
                    <Link
                      to="/forgot-password"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-xs font-semibold text-indigo-500 hover:text-indigo-600 dark:hover:text-indigo-400"
                    >
                      Forgot password?
                    </Link>
                  </div>
                  <div className="relative">
                    <Lock className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-surface-400 pointer-events-none" />
                    <input
                      id="agent-login-password"
                      type={showLoginPassword ? 'text' : 'password'}
                      autoComplete="current-password"
                      required
                      className="input-field pl-10 pr-10"
                      placeholder="••••••••"
                      value={loginPassword}
                      onChange={(e) => setLoginPassword(e.target.value)}
                    />
                    <button
                      type="button"
                      onClick={() => setShowLoginPassword((prev) => !prev)}
                      className="absolute right-3 top-1/2 -translate-y-1/2 text-surface-400 hover:text-surface-600"
                      aria-label={showLoginPassword ? 'Hide password' : 'Show password'}
                    >
                      {showLoginPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>
                <button
                  type="submit"
                  disabled={submitting}
                  className="btn-primary w-full min-h-[46px] flex items-center justify-center gap-2"
                >
                  {submitting ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
                  Sign In to Continue
                </button>
              </form>
            ) : (
              <form onSubmit={handleInlineSignup} className="space-y-4" noValidate>
                <div>
                  <label htmlFor="agent-signup-name" className="label-text">Display Name</label>
                  <div className="relative">
                    <User className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-surface-400 pointer-events-none" />
                    <input
                      id="agent-signup-name"
                      type="text"
                      autoComplete="name"
                      required
                      className="input-field pl-10"
                      placeholder="Your Name"
                      value={signupName}
                      onChange={(e) => setSignupName(e.target.value)}
                    />
                  </div>
                </div>
                <div>
                  <label htmlFor="agent-signup-email" className="label-text">Email</label>
                  <div className="relative">
                    <Mail className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-surface-400 pointer-events-none" />
                    <input
                      id="agent-signup-email"
                      type="email"
                      autoComplete="email"
                      required
                      className="input-field pl-10"
                      placeholder="you@example.com"
                      value={signupEmail}
                      onChange={(e) => setSignupEmail(e.target.value)}
                    />
                  </div>
                </div>
                <div>
                  <label htmlFor="agent-signup-password" className="label-text">Password</label>
                  <div className="relative">
                    <Lock className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-surface-400 pointer-events-none" />
                    <input
                      id="agent-signup-password"
                      type={showSignupPassword ? 'text' : 'password'}
                      autoComplete="new-password"
                      required
                      className="input-field pl-10 pr-10"
                      placeholder="Min. 6 characters"
                      value={signupPassword}
                      onChange={(e) => setSignupPassword(e.target.value)}
                    />
                    <button
                      type="button"
                      onClick={() => setShowSignupPassword((prev) => !prev)}
                      className="absolute right-3 top-1/2 -translate-y-1/2 text-surface-400 hover:text-surface-600"
                      aria-label={showSignupPassword ? 'Hide password' : 'Show password'}
                    >
                      {showSignupPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>
                <div>
                  <label htmlFor="agent-signup-confirm" className="label-text">Confirm Password</label>
                  <div className="relative">
                    <Lock className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-surface-400 pointer-events-none" />
                    <input
                      id="agent-signup-confirm"
                      type={showSignupPassword ? 'text' : 'password'}
                      autoComplete="new-password"
                      required
                      className="input-field pl-10"
                      placeholder="Re-enter password"
                      value={signupConfirm}
                      onChange={(e) => setSignupConfirm(e.target.value)}
                    />
                  </div>
                </div>
                <button
                  type="submit"
                  disabled={submitting}
                  className="btn-primary w-full min-h-[46px] flex items-center justify-center gap-2"
                >
                  {submitting ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
                  Create Account &amp; Verify Email
                </button>
              </form>
            )}

            <button
              type="button"
              onClick={handleDeny}
              disabled={submitting}
              className="btn-secondary w-full min-h-[44px]"
            >
              Deny Access
            </button>
          </div>
        )}

        {/* State 2: Authenticated, email unverified */}
        {user && !isEmailVerified && (
          <div className="space-y-4">
            <div className="p-4 rounded-xl bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 space-y-1.5">
              <p className="text-sm font-semibold text-amber-800 dark:text-amber-300">
                Email verification required
              </p>
              <p className="text-xs text-amber-700 dark:text-amber-400 leading-relaxed">
                {verificationNotice ||
                  'Please verify your email address before approving access for your local AI Agent.'}
              </p>
            </div>
            <div className="flex flex-col sm:flex-row gap-3">
              <button
                type="button"
                onClick={handleResendVerification}
                disabled={submitting || resendCooldown > 0}
                className="btn-secondary flex-1 min-h-[44px] text-sm"
              >
                {resendCooldown > 0 ? `Resend in ${resendCooldown}s` : 'Resend Verification Email'}
              </button>
              <button
                type="button"
                onClick={handleRefreshVerification}
                disabled={submitting}
                className="btn-primary flex-1 min-h-[44px] text-sm inline-flex items-center justify-center gap-2"
              >
                {submitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle2 className="w-4 h-4" />}
                I&apos;ve verified my email
              </button>
            </div>
            <button
              type="button"
              onClick={handleDeny}
              disabled={submitting}
              className="btn-secondary w-full min-h-[44px]"
            >
              Deny Access
            </button>
          </div>
        )}

        {/* State 3: Authenticated & verified, reauthentication required */}
        {user && isEmailVerified && needsReauth && (
          <form onSubmit={handleReauthenticate} className="space-y-4" noValidate>
            {hasPasswordProvider ? (
              <>
                <div>
                  <label htmlFor="agent-reauth-password" className="label-text">
                    Confirm Your Password
                  </label>
                  <div className="relative">
                    <Lock className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-surface-400 pointer-events-none" />
                    <input
                      id="agent-reauth-password"
                      type={showReauthPassword ? 'text' : 'password'}
                      autoComplete="current-password"
                      required
                      className="input-field pl-10 pr-10"
                      placeholder="Enter your password"
                      value={reauthPassword}
                      onChange={(e) => setReauthPassword(e.target.value)}
                    />
                    <button
                      type="button"
                      onClick={() => setShowReauthPassword((prev) => !prev)}
                      className="absolute right-3 top-1/2 -translate-y-1/2 text-surface-400 hover:text-surface-600"
                      aria-label={showReauthPassword ? 'Hide password' : 'Show password'}
                    >
                      {showReauthPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>
                <div className="flex gap-3">
                  <button
                    type="button"
                    onClick={handleDeny}
                    disabled={submitting}
                    className="btn-secondary flex-1 min-h-[46px]"
                  >
                    Deny Access
                  </button>
                  <button
                    type="submit"
                    disabled={submitting}
                    className="btn-primary flex-1 min-h-[46px] flex items-center justify-center gap-2"
                  >
                    {submitting ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
                    Confirm &amp; Approve
                  </button>
                </div>
              </>
            ) : (
              <div className="space-y-3">
                <p className="text-xs text-surface-600 dark:text-surface-300">
                  Password reauthentication is unavailable for this sign-in provider. Please switch accounts or deny access.
                </p>
                <button
                  type="button"
                  onClick={handleDeny}
                  disabled={submitting}
                  className="btn-secondary w-full min-h-[44px]"
                >
                  Deny Access
                </button>
              </div>
            )}
          </form>
        )}

        {/* State 4: Authenticated & verified — Consent Approve / Deny */}
        {user && isEmailVerified && !needsReauth && (
          <div className="flex flex-col sm:flex-row gap-3">
            <button
              type="button"
              onClick={handleDeny}
              disabled={submitting}
              className="btn-secondary flex-1 min-h-[48px]"
            >
              Deny Access
            </button>
            <button
              type="button"
              onClick={handleApprove}
              disabled={submitting}
              className="btn-primary flex-1 min-h-[48px] flex items-center justify-center gap-2"
            >
              {submitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle2 className="w-4 h-4" />}
              Approve Access
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
