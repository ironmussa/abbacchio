/** Console methods the transports intercept, in a stable order. */
export const CONSOLE_METHODS = ['log', 'info', 'warn', 'error', 'debug'] as const;

export type ConsoleMethod = (typeof CONSOLE_METHODS)[number];

export type ConsoleFn = (...args: unknown[]) => void;

/** Pino level for each console method. */
export const CONSOLE_LEVELS: Record<ConsoleMethod, number> = {
  debug: 20,
  log: 30,
  info: 30,
  warn: 40,
  error: 50,
};

/** Bind the current console methods, so they survive being patched later. */
export function bindConsole(): Record<ConsoleMethod, ConsoleFn> {
  return {
    log: console.log.bind(console),
    info: console.info.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console),
    debug: console.debug.bind(console),
  };
}
