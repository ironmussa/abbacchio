import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';

import { asError, useErrorText } from './useSubmit';

/** Loads a list and reloads it after each change; failures appear as a notice. */
export function useList<Item>(load: () => Promise<Item[]>) {
  const errorText = useErrorText();
  const [items, setItems] = useState<Item[] | null>(null);
  const loadRef = useRef(load);
  const errorTextRef = useRef(errorText);

  useEffect(() => {
    errorTextRef.current = errorText;
  }, [errorText]);

  const reload = useCallback(async () => {
    try {
      setItems(await loadRef.current());
    } catch (error) {
      toast.error(errorTextRef.current(asError(error)));
    }
  }, []);

  useEffect(() => {
    reload();
  }, [reload]);

  /** Runs a change and shows the list as the server has it now, also when it failed. */
  const change = useCallback(
    async (action: () => Promise<object | void>) => {
      try {
        await action();
      } catch (error) {
        toast.error(errorTextRef.current(asError(error)));
      }

      await reload();
    },
    [reload],
  );

  return { items, reload, change };
}
