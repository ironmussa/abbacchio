import { useCallback, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { ApiError } from '../../lib/api';

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- takes what a catch gives
export const asError = (thrown: unknown): Error =>
  thrown instanceof Error ? thrown : new Error(String(thrown));

/** Turns a refusal into a sentence in the person's language. */
export function useErrorText() {
  const { t, i18n } = useTranslation('account');

  return useCallback(
    (error: Error): string => {
      if (!(error instanceof ApiError)) return t('errors.NETWORK');

      const key = `errors.${error.code}`;

      // SAFETY: `exists` has just found the key.
      return i18n.exists(key, { ns: 'account' }) ? t(key as 'errors.NETWORK') : error.message;
    },
    [t, i18n],
  );
}

/** State of a form that sends one request: whether it is on its way, and why it failed. */
export function useSubmit(send: () => Promise<void>) {
  const errorText = useErrorText();
  const [isSending, setIsSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setIsSending(true);
    setError(null);

    try {
      await send();
    } catch (failure) {
      setError(errorText(asError(failure)));
    } finally {
      setIsSending(false);
    }
  };

  return { submit, isSending, error, setError };
}
