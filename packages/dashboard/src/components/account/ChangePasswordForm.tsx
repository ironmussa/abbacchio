import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';

import { changePassword, signOut } from '../../lib/accounts';
import { useSession } from '../../session/session-context';
import { Field } from './Field';
import { FormError } from './FormError';
import { useSubmit } from './useSubmit';

const MIN_LENGTH = 12;

interface ChangePasswordFormProps {
  onChanged: () => Promise<void> | void;
  canSignOut?: boolean;
}

export function ChangePasswordForm({ onChanged, canSignOut }: ChangePasswordFormProps) {
  const { t } = useTranslation('account');
  const { session, refresh } = useSession();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [repeated, setRepeated] = useState('');

  const { submit, isSending, error, setError } = useSubmit(async () => {
    if (next !== repeated) {
      setError(t('password.different'));

      return;
    }

    await changePassword(current, next);
    await onChanged();
  });

  return (
    <form onSubmit={submit} className="space-y-4">
      {/* Tells password managers whose password this is. */}
      <input type="hidden" autoComplete="username" value={session.user?.email ?? ''} readOnly />
      <Field
        label={t('fields.currentPassword')}
        type="password"
        autoComplete="current-password"
        required
        autoFocus
        value={current}
        onChange={(e) => setCurrent(e.target.value)}
      />
      <Field
        label={t('fields.newPassword')}
        hint={t('password.hint', { min: MIN_LENGTH })}
        type="password"
        autoComplete="new-password"
        required
        minLength={MIN_LENGTH}
        value={next}
        onChange={(e) => setNext(e.target.value)}
      />
      <Field
        label={t('fields.repeatPassword')}
        type="password"
        autoComplete="new-password"
        required
        value={repeated}
        onChange={(e) => setRepeated(e.target.value)}
      />
      <FormError>{error}</FormError>
      <Button type="submit" className="w-full" disabled={isSending}>
        {t('password.submit')}
      </Button>
      {canSignOut && (
        <Button
          type="button"
          variant="ghost"
          className="w-full"
          onClick={() => signOut().finally(refresh)}
        >
          {t('menu.signOut')}
        </Button>
      )}
    </form>
  );
}
