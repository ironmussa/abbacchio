import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';

import { signIn } from '../../lib/accounts';
import { Field } from './Field';
import { FormError } from './FormError';
import { useSubmit } from './useSubmit';

export function SignInForm({ onSignedIn }: { onSignedIn: () => Promise<void> }) {
  const { t } = useTranslation('account');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');

  const { submit, isSending, error } = useSubmit(async () => {
    await signIn(email, password);
    await onSignedIn();
  });

  return (
    <form onSubmit={submit} className="space-y-4">
      <Field
        label={t('fields.email')}
        type="email"
        autoComplete="username"
        required
        autoFocus
        value={email}
        onChange={(e) => setEmail(e.target.value)}
      />
      <Field
        label={t('fields.password')}
        type="password"
        autoComplete="current-password"
        required
        value={password}
        onChange={(e) => setPassword(e.target.value)}
      />
      <FormError>{error}</FormError>
      <Button type="submit" className="w-full" disabled={isSending}>
        {t('signIn.submit')}
      </Button>
    </form>
  );
}
