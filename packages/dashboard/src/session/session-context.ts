import { createContext, useContext } from 'react';

import type { Session } from '../lib/accounts';

export interface SessionValue {
  session: Session;
  /** Asks the server again who is signed in. */
  refresh: () => Promise<void>;
}

export const SessionContext = createContext<SessionValue>({
  session: { mode: 'open', user: null },
  refresh: async () => {},
});

export const useSession = () => useContext(SessionContext);

/** Whether to offer clearing logs and deleting channels. The server decides in any case. */
export function useCanDelete(): boolean {
  const { mode, user } = useSession().session;

  return mode !== 'users' || (user?.permissions.includes('delete') ?? false);
}
