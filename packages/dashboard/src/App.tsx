import { useCallback, useMemo } from 'react';
import { BrowserRouter, useSearchParams } from 'react-router-dom';

import { LogViewer } from './components/LogViewer';
import { Toaster } from './components/ui/sonner';

type ViewType = 'logs' | 'metrics' | 'traces';

const VALID_VIEWS: ViewType[] = ['logs', 'metrics', 'traces'];

function isViewType(value: string): value is ViewType {
  return VALID_VIEWS.some((view) => view === value);
}

function AppContent() {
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

  return (
    <>
      <LogViewer activeView={activeView} onViewChange={setActiveView} />
      <Toaster position="bottom-right" />
    </>
  );
}

function App() {
  return (
    <BrowserRouter>
      <AppContent />
    </BrowserRouter>
  );
}

export default App;
