import { useCallback, useMemo } from 'react';
import { BrowserRouter, Route, Routes, useSearchParams } from 'react-router-dom';

import { AccountPage } from './components/account/AccountPage';
import { LogViewer } from './components/LogViewer';
import { Toaster } from './components/ui/sonner';
import { SessionGate } from './session/SessionGate';

type ViewType = 'logs' | 'metrics' | 'traces';

const VALID_VIEWS: ViewType[] = ['logs', 'metrics', 'traces'];

function isViewType(value: string): value is ViewType {
  return VALID_VIEWS.some((view) => view === value);
}

function LogsPage() {
  const [searchParams, setSearchParams] = useSearchParams();

  const activeView = useMemo<ViewType>(() => {
    const param = searchParams.get('view');

    return param && isViewType(param) ? param : 'logs';
  }, [searchParams]);

  const setActiveView = useCallback(
    (view: ViewType) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);

          if (view === 'logs') {
            next.delete('view');
          } else {
            next.set('view', view);
          }

          return next;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  return <LogViewer activeView={activeView} onViewChange={setActiveView} />;
}

function App() {
  return (
    <BrowserRouter>
      <SessionGate>
        <Routes>
          <Route path="/account/:page" element={<AccountPage />} />
          <Route path="*" element={<LogsPage />} />
        </Routes>
      </SessionGate>
      <Toaster position="bottom-right" />
    </BrowserRouter>
  );
}

export default App;
