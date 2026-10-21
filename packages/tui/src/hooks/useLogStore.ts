import { useState, useCallback, useMemo } from 'react';
import { LOG_LEVELS, type JsonObject, type LogEntry, type FilterState, type LogLevelNumber, type LogLevelLabel } from '../types/index.js';
import { tryDecrypt } from '../lib/crypto.js';
import { isJsonObject, isNumber, isString } from '../lib/guards.js';

// Known fields that are part of LogEntry structure (not data)
const KNOWN_FIELDS = new Set(['level', 'time', 'msg', 'message', 'namespace', 'name']);

const LEVEL_LABELS = new Map<number, LogLevelLabel>(
  Object.entries(LOG_LEVELS).map(([level, label]) => [Number(level), label]),
);

/** Fields of a decrypted log that are not part of the LogEntry structure. */
function extractDataFields(incoming: JsonObject): JsonObject {
  return Object.fromEntries(Object.entries(incoming).filter(([key]) => !KNOWN_FIELDS.has(key)));
}

/**
 * The entry a decrypted payload describes, keeping the envelope's id and
 * channel; null when the payload is not a JSON object.
 */
function decryptedEntry(log: LogEntry, decrypted: string): LogEntry | null {
  let parsed: unknown;

  try {
    parsed = JSON.parse(decrypted);
  } catch {
    return null;
  }

  if (!isJsonObject(parsed)) return null;

  const level = isNumber(parsed.level) ? parsed.level : 30;

  return {
    id: log.id,
    channel: log.channel,
    level,
    levelLabel: LEVEL_LABELS.get(level) || 'info',
    time: (isNumber(parsed.time) && parsed.time) || log.time,
    msg: stringField(parsed.msg) || stringField(parsed.message) || '',
    namespace: stringField(parsed.namespace) || stringField(parsed.name),
    data: extractDataFields(parsed),
    encrypted: false,
  };
}

/** A non-empty string field, or undefined. */
function stringField(value: JsonObject[string] | undefined): string | undefined {
  return isString(value) && value ? value : undefined;
}

const MAX_LOGS = 10000;

interface LogStoreState {
  logs: LogEntry[];
  paused: boolean;
  filter: FilterState;
}

interface LogStoreActions {
  addLog: (log: LogEntry) => void;
  addLogs: (logs: LogEntry[]) => void;
  clear: () => void;
  togglePause: () => void;
  setLevelFilter: (level: LogLevelNumber | null) => void;
  setSearch: (search: string) => void;
  setNamespaceFilter: (namespace?: string) => void;
}

export interface LogStore extends LogStoreState, LogStoreActions {
  filteredLogs: LogEntry[];
}

export function useLogStore(secretKey?: string): LogStore {
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [paused, setPaused] = useState(false);

  const [filter, setFilter] = useState<FilterState>({
    level: null,
    search: '',
    namespace: undefined,
  });

  // Decrypt log if needed
  const processLog = useCallback((log: LogEntry): LogEntry => {
    if (!log.encrypted || !log.encryptedData || !secretKey) return log;

    const decrypted = tryDecrypt(log.encryptedData, secretKey);

    return (decrypted && decryptedEntry(log, decrypted)) || log;
  }, [secretKey]);

  const addLog = useCallback((log: LogEntry) => {
    if (paused) return;

    const processed = processLog(log);
    setLogs(prev => {
      const newLogs = [...prev, processed];

      if (newLogs.length > MAX_LOGS) {
        return newLogs.slice(-MAX_LOGS);
      }

      return newLogs;
    });
  }, [paused, processLog]);

  const addLogs = useCallback((newLogs: LogEntry[]) => {
    if (paused) return;

    const processed = newLogs.map(processLog);
    setLogs(prev => {
      const combined = [...prev, ...processed];

      if (combined.length > MAX_LOGS) {
        return combined.slice(-MAX_LOGS);
      }

      return combined;
    });
  }, [paused, processLog]);

  const clear = useCallback(() => {
    setLogs([]);
  }, []);

  const togglePause = useCallback(() => {
    setPaused(p => !p);
  }, []);

  const setLevelFilter = useCallback((level: LogLevelNumber | null) => {
    setFilter(f => ({ ...f, level }));
  }, []);

  const setSearch = useCallback((search: string) => {
    setFilter(f => ({ ...f, search }));
  }, []);

  const setNamespaceFilter = useCallback((namespace?: string) => {
    setFilter(f => ({ ...f, namespace }));
  }, []);

  // Filter logs based on current filter state
  const filteredLogs = useMemo(() => {
    return logs.filter(log => {
      // Level filter
      if (filter.level !== null && log.level < filter.level) {
        return false;
      }

      // Namespace filter
      if (filter.namespace && log.namespace !== filter.namespace) {
        return false;
      }

      // Search filter
      if (filter.search) {
        const searchLower = filter.search.toLowerCase();
        const msgMatch = log.msg.toLowerCase().includes(searchLower);
        const nsMatch = log.namespace?.toLowerCase().includes(searchLower);
        const dataMatch = JSON.stringify(log.data).toLowerCase().includes(searchLower);

        if (!msgMatch && !nsMatch && !dataMatch) {
          return false;
        }
      }

      return true;
    });
  }, [logs, filter]);

  return {
    logs,
    paused,
    filter,
    filteredLogs,
    addLog,
    addLogs,
    clear,
    togglePause,
    setLevelFilter,
    setSearch,
    setNamespaceFilter,
  };
}
