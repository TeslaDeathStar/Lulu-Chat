import {PRODUCT_NAME} from '../lib/rolePresentation';
import { useState } from 'react';
import {
  AlertCircle,
  Check,
  Clock,
  Eye,
  EyeOff,
  Lock,
  ShieldCheck,
} from 'lucide-react';
import type { AuthStatus } from '../shared/types';
import { loginAuth, setupAuth } from '../lib/api';
import { LuluEmblem } from './LuluEmblem';

interface AuthGateProps {
  status: AuthStatus;
  onAuthenticated: (nextStatus: AuthStatus) => void;
}

interface PasswordRule {
  label: string;
  met: boolean;
}

function evaluatePasswordRules(password: string): PasswordRule[] {
  return [
    { label: '12+ characters', met: password.length >= 12 },
    { label: 'Uppercase letter', met: /[A-Z]/.test(password) },
    { label: 'Lowercase letter', met: /[a-z]/.test(password) },
    { label: 'Number', met: /[0-9]/.test(password) },
    { label: 'Symbol', met: /[^A-Za-z0-9]/.test(password) },
  ];
}

export function AuthGate({ status, onAuthenticated }: AuthGateProps) {
  const isEnrollment = !status.initialized;

  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [setupNote, setSetupNote] = useState('');
  const [bootstrapToken,setBootstrapToken]=useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const rules = evaluatePasswordRules(password);
  const allRulesMet = rules.every((r) => r.met);
  const confirmMatches = password.length > 0 && password === confirmPassword;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const trimmedUser = username.trim();
    if (!trimmedUser) {
      setError('Enter your username or email.');
      return;
    }

    if (isEnrollment) {
      if (!allRulesMet) {
        setError('Password does not meet all strength requirements.');
        return;
      }
      if (!confirmMatches) {
        setError('Password confirmation does not match.');
        return;
      }
    } else if (!password) {
      setError('Enter your password to sign in.');
      return;
    }

    setSubmitting(true);
    try {
      const nextStatus = isEnrollment
        ? await setupAuth({
            username: trimmedUser,
            password,
            confirmPassword,
            bootstrapToken,
            setupNote: setupNote.trim() || undefined,
          })
        : await loginAuth({
            username: trimmedUser,
            password,
          });
      setPassword('');
      setConfirmPassword('');
      setBootstrapToken('');
      onAuthenticated(nextStatus);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="lulu-auth-viewport relative flex h-full w-full items-center justify-center overflow-y-auto bg-[var(--bg-canvas)] px-4 py-10 text-[var(--text-primary)]">
      <div className="relative z-10 w-full max-w-[430px] shrink-0">
        <div className="mb-7 flex flex-col items-center text-center">
          <div className="relative mb-5">
            <div
              aria-hidden="true"
              className="pointer-events-none absolute -inset-4 rounded-full bg-[var(--accent-glow-soft)] blur-xl"
            />
            <LuluEmblem size="lg" className="relative" />
          </div>

          <h1 className="text-2xl font-semibold tracking-tight text-[var(--text-primary)]">
            {isEnrollment ? 'Enroll '+PRODUCT_NAME : 'Sign in to '+PRODUCT_NAME}
          </h1>
          <p className="mt-1.5 text-xs leading-relaxed text-[var(--text-muted)] max-w-sm">
            {isEnrollment
              ? 'Create the single administrator account to claim this workspace. One-time enrollment locks automatically once completed.'
              : 'Sign in with your account to access your workspace.'}
          </p>
        </div>

        <form
          onSubmit={(e) => void handleSubmit(e)}
          className="rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)] backdrop-blur-xl p-6 shadow-[var(--shadow-card)] space-y-4"
        >
          {status.idleLocked && !isEnrollment && (
            <div className="flex items-start gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-900 dark:text-amber-200">
              <Clock className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400 mt-0.5" />
              <span>Your session was locked due to inactivity. Sign in again to continue.</span>
            </div>
          )}

          {error && (
            <div className="flex items-start gap-2 rounded-xl border border-red-500/35 bg-red-500/10 px-3.5 py-2.5 text-xs text-red-800 dark:text-red-200">
              <AlertCircle className="h-4 w-4 shrink-0 text-red-600 dark:text-red-400 mt-0.5" />
              <span className="break-words">{error}</span>
            </div>
          )}

          {isEnrollment&&<div><label htmlFor="lulu-bootstrap" className="block text-xs mb-1.5">One-time enrollment token</label><input id="lulu-bootstrap" type="password" value={bootstrapToken} onChange={e=>setBootstrapToken(e.target.value)} required autoComplete="off" className="w-full rounded-xl border border-[var(--border-default)] bg-[var(--bg-input)] px-3.5 py-2.5 text-sm" /></div>}
          <div>
            <label
              htmlFor="lulu-auth-username"
              className="block text-xs font-medium text-[var(--text-secondary)] mb-1.5"
            >
              {isEnrollment?'Administrator username or email':'Username or email'}
            </label>
            <input
              id="lulu-auth-username"
              type="text"
              required
              autoFocus
              autoComplete="username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="admin@workspace.local"
              className="w-full rounded-xl border border-[var(--border-default)] bg-[var(--bg-input)] px-3.5 py-2.5 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-subtle)] focus:border-[var(--accent-border)] focus:outline-none focus:ring-2 focus:ring-[var(--accent-ring)] transition-colors"
            />
          </div>

          <div>
            <label
              htmlFor="lulu-auth-password"
              className="block text-xs font-medium text-[var(--text-secondary)] mb-1.5"
            >
              {isEnrollment ? 'Strong password' : 'Password'}
            </label>
            <div className="relative">
              <input
                id="lulu-auth-password"
                type={showPassword ? 'text' : 'password'}
                required
                autoComplete={isEnrollment ? 'new-password' : 'current-password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={isEnrollment ? 'At least 12 characters with symbols' : 'Enter password'}
                className="w-full rounded-xl border border-[var(--border-default)] bg-[var(--bg-input)] pl-3.5 pr-10 py-2.5 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-subtle)] focus:border-[var(--accent-border)] focus:outline-none focus:ring-2 focus:ring-[var(--accent-ring)] transition-colors"
              />
              <button
                type="button"
                onClick={() => setShowPassword((v) => !v)}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-subtle)] hover:text-[var(--text-primary)] transition-colors"
              >
                {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>

            {isEnrollment && (
              <div className="mt-2.5 grid grid-cols-2 gap-x-3 gap-y-1">
                {rules.map((rule) => (
                  <div
                    key={rule.label}
                    className={`flex items-center gap-1.5 text-[11px] ${
                      rule.met
                        ? 'text-emerald-700 dark:text-emerald-400'
                        : 'text-[var(--text-subtle)]'
                    }`}
                  >
                    <Check
                      className={`h-3 w-3 shrink-0 ${
                        rule.met ? 'opacity-100' : 'opacity-25'
                      }`}
                    />
                    <span>{rule.label}</span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {isEnrollment && (
            <>
              <div>
                <label
                  htmlFor="lulu-auth-confirm"
                  className="block text-xs font-medium text-[var(--text-secondary)] mb-1.5"
                >
                  Confirm password
                </label>
                <input
                  id="lulu-auth-confirm"
                  type={showPassword ? 'text' : 'password'}
                  required
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="Re-enter your password"
                  className={`w-full rounded-xl border bg-[var(--bg-input)] px-3.5 py-2.5 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-subtle)] focus:outline-none focus:ring-2 transition-colors ${
                    confirmPassword && !confirmMatches
                      ? 'border-red-500/50 focus:border-red-500/70 focus:ring-red-500/25'
                      : 'border-[var(--border-default)] focus:border-[var(--accent-border)] focus:ring-[var(--accent-ring)]'
                  }`}
                />
              </div>

              <div>
                <label
                  htmlFor="lulu-auth-note"
                  className="block text-xs font-medium text-[var(--text-secondary)] mb-1.5"
                >
                  Setup note{' '}
                  <span className="font-normal text-[var(--text-subtle)]">(optional)</span>
                </label>
                <input
                  id="lulu-auth-note"
                  type="text"
                  maxLength={280}
                  value={setupNote}
                  onChange={(e) => setSetupNote(e.target.value)}
                  placeholder="e.g. Primary workstation instance"
                  className="w-full rounded-xl border border-[var(--border-default)] bg-[var(--bg-input)] px-3.5 py-2.5 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-subtle)] focus:border-[var(--accent-border)] focus:outline-none focus:ring-2 focus:ring-[var(--accent-ring)] transition-colors"
                />
              </div>
            </>
          )}

          <button
            type="submit"
            disabled={submitting || (isEnrollment && (!allRulesMet || !confirmMatches))}
            className="mt-2 flex w-full items-center justify-center gap-2 rounded-xl bg-[var(--accent)] px-4 py-2.5 text-sm font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] disabled:bg-[var(--bg-chip)] disabled:text-[var(--text-subtle)] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]"
          >
            {isEnrollment ? (
              <ShieldCheck className="h-4 w-4 shrink-0" />
            ) : (
              <Lock className="h-4 w-4 shrink-0" />
            )}
            <span>
              {submitting
                ? isEnrollment
                  ? 'Enrolling administrator...'
                  : 'Verifying...'
                : isEnrollment
                  ? 'Complete enrollment'
                  : 'Sign in'}
            </span>
          </button>

          <div className="pt-1 text-center text-[11px] text-[var(--text-subtle)]">
            Argon2id credential hashing · HttpOnly server session cookies
          </div>
        </form>
      </div>
    </div>
  );
}
