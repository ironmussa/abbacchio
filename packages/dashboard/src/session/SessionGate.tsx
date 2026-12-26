import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { AuthPage } from '../components/account/AuthPage';
import { ChangePasswordForm } from '../components/account/ChangePasswordForm';
import { SignInForm } from '../components/account/SignInForm';
import { getSession, type Session } from '../lib/accounts';
import { onAccessProblem } from '../lib/api';
import { SessionContext } from './session-context';

/**
 * Shows the dashboard to whoever may use it, and otherwise what is missing. The
 * address does not change, so signing in returns to the same view.
 */
export function SessionGate({ children }: { children: ReactNode }) {
  const { t } = useTranslation('account');
  const [session, setSession] = useState<Session | null>(null);
  const [isRefused, setIsRefused] = useState(false);

  const inFlight = useRef<Promise<void> | null>(null);

  // Several requests are refused at once when a session ends: ask only once.
  const refresh = useCallback(() => {
    inFlight.current ??= getSession()
      .then(setSession)
      // A server that does not answer yet is treated as open: the views retry on their own.
      .catch(() => setSession((current) => current ?? { mode: 'open', user: null }))
      .finally(() => {
        inFlight.current = null;
      });

    return inFlight.current;
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  useEffect(
    () =>
      onAccessProblem(async (problem) => {
        await refresh();

        if (problem === 'signed-out') setIsRefused(true);
      }),
    [refresh],
  );

  const value = useMemo(() => (session ? { session, refresh } : null), [session, refresh]);

  if (!value) return null;

  const { mode, user } = value.session;

  if (mode === 'key' && isRefused) {
    return (
      <AuthPage title={t('keyOnly.title')} description={t('keyOnly.description')}>
        <code className="rounded bg-muted px-2 py-1 text-sm">ABBACCHIO_AUTH=users</code>
      </AuthPage>
    );
  }

  if (mode === 'users' && !user) {
    return (
      <AuthPage title={t('signIn.title')} description={t('signIn.description')}>
        <SignInForm onSignedIn={refresh} />
      </AuthPage>
    );
  }

  if (user?.mustChangePassword) {
    return (
      <SessionContext.Provider value={value}>
        <AuthPage title={t('password.title')} description={t('password.temporary')}>
          <ChangePasswordForm onChanged={refresh} canSignOut />
        </AuthPage>
      </SessionContext.Provider>
    );
  }

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}
