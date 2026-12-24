import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'bun:test';

import { AbbacchioClient } from '../client.js';
import { Logger, createLogger, LOG_LEVELS, loggerDependencies } from '../logger.js';

// A real client that never sends; the spies record what the logger hands it.
interface ClientSpies {
  create: MockInstance<typeof loggerDependencies.createClient>;
  add: MockInstance<AbbacchioClient['add']>;
  addMetric: MockInstance<AbbacchioClient['addMetric']>;
  addSpan: MockInstance<AbbacchioClient['addSpan']>;
}

interface NetworkSpies {
  startNetworkCapture: MockInstance<typeof loggerDependencies.startNetworkCapture>;
  stopNetworkCapture: MockInstance<typeof loggerDependencies.stopNetworkCapture>;
}

let client: ClientSpies;
let network: NetworkSpies;

describe('Logger', () => {
  beforeEach(() => {
    const instance = new AbbacchioClient({ endpoint: 'http://localhost/api/logs', enabled: false });

    client = {
      create: vi.spyOn(loggerDependencies, 'createClient').mockReturnValue(instance),
      add: vi.spyOn(instance, 'add'),
      addMetric: vi.spyOn(instance, 'addMetric'),
      addSpan: vi.spyOn(instance, 'addSpan'),
    };

    network = {
      startNetworkCapture: vi
        .spyOn(loggerDependencies, 'startNetworkCapture')
        .mockImplementation(() => {}),
      stopNetworkCapture: vi
        .spyOn(loggerDependencies, 'stopNetworkCapture')
        .mockImplementation(() => {}),
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('initialization', () => {
    it('should create a logger with default options', () => {
      const logger = createLogger();
      expect(logger).toBeInstanceOf(Logger);
      expect(client.create).toHaveBeenCalledWith({});
    });

    it('should pass options to client and start network capture if enabled', () => {
      createLogger({ name: 'test-app', level: 'warn', captureFetch: true });
      expect(client.create).toHaveBeenCalledWith(expect.objectContaining({ name: 'test-app' }));
      expect(network.startNetworkCapture).toHaveBeenCalledWith(
        expect.objectContaining({ captureFetch: true, name: 'test-app' }),
        expect.any(Function),
      );
    });
  });

  describe('logging levels', () => {
    it('should log messages at appropriate levels', () => {
      const logger = createLogger({ level: 'trace' });

      logger.trace('trace message');
      logger.debug('debug message');
      logger.info('info message');
      logger.warn('warn message');
      logger.error('error message');
      logger.fatal('fatal message');

      expect(client.add).toHaveBeenCalledTimes(6);
      expect(client.add.mock.calls[0][0]).toMatchObject({
        level: LOG_LEVELS.trace,
        msg: 'trace message',
      });
      expect(client.add.mock.calls[1][0]).toMatchObject({
        level: LOG_LEVELS.debug,
        msg: 'debug message',
      });
      expect(client.add.mock.calls[2][0]).toMatchObject({
        level: LOG_LEVELS.info,
        msg: 'info message',
      });
      expect(client.add.mock.calls[3][0]).toMatchObject({
        level: LOG_LEVELS.warn,
        msg: 'warn message',
      });
      expect(client.add.mock.calls[4][0]).toMatchObject({
        level: LOG_LEVELS.error,
        msg: 'error message',
      });
      expect(client.add.mock.calls[5][0]).toMatchObject({
        level: LOG_LEVELS.fatal,
        msg: 'fatal message',
      });
    });

    it('should respect minimum log level', () => {
      const logger = createLogger({ level: 'warn' });

      logger.info('info message'); // Should be filtered out
      logger.warn('warn message'); // Should be logged
      logger.error('error message'); // Should be logged

      expect(client.add).toHaveBeenCalledTimes(2);
      expect(client.add.mock.calls[0][0].level).toBe(LOG_LEVELS.warn);
      expect(client.add.mock.calls[1][0].level).toBe(LOG_LEVELS.error);
    });

    it('should allow changing log level at runtime', () => {
      const logger = createLogger({ level: 'error' });

      logger.warn('ignored');
      logger.setLevel('warn');
      logger.warn('logged');

      expect(client.add).toHaveBeenCalledTimes(1);
      expect(client.add.mock.calls[0][0].msg).toBe('logged');
    });
  });

  describe('log method signatures', () => {
    it('should handle (msg, data) signature', () => {
      const logger = createLogger();

      logger.info('user logged in', { userId: 123 });

      expect(client.add).toHaveBeenCalledTimes(1);
      expect(client.add.mock.calls[0][0]).toMatchObject({
        msg: 'user logged in',
        userId: 123,
      });
    });

    it('should handle (data, msg) signature', () => {
      const logger = createLogger();

      logger.info({ userId: 123 }, 'user logged in');

      expect(client.add).toHaveBeenCalledTimes(1);
      expect(client.add.mock.calls[0][0]).toMatchObject({
        msg: 'user logged in',
        userId: 123,
      });
    });
  });

  describe('child loggers', () => {
    it('should inherit bindings and properties', () => {
      const parent = createLogger({ name: 'parent-app' });

      const child = parent.child({ component: 'auth' });
      child.info('login attempt');

      expect(client.add).toHaveBeenCalledTimes(1);
      expect(client.add.mock.calls[0][0]).toMatchObject({
        name: 'parent-app',
        msg: 'login attempt',
        component: 'auth',
      });
    });

    it('should allow nested child bindings', () => {
      const parent = createLogger();
      const child1 = parent.child({ level1: true });
      const child2 = child1.child({ level2: true });

      child2.info('deep child');

      expect(client.add.mock.calls[0][0]).toMatchObject({
        msg: 'deep child',
        level1: true,
        level2: true,
      });
    });
  });

  describe('dynamic network capture', () => {
    it('should start and stop network capture', () => {
      const logger = createLogger();

      logger.enableNetworkCapture({ captureXhr: true });
      expect(network.startNetworkCapture).toHaveBeenCalledWith(
        expect.objectContaining({ captureXhr: true }),
        expect.any(Function),
      );

      logger.disableNetworkCapture();
      expect(network.stopNetworkCapture).toHaveBeenCalled();
    });
  });

  describe('metrics and spans', () => {
    it('should forward metrics to client', () => {
      const logger = createLogger();

      const metric = { name: 'cpu', value: 50 };
      logger.metric(metric);

      expect(client.addMetric).toHaveBeenCalledWith(metric);
    });

    it('should create and end spans', () => {
      const logger = createLogger();

      const span = logger.startSpan('db.query');
      span.end('OK');

      expect(client.addSpan).toHaveBeenCalledTimes(1);
      const spanArg = client.addSpan.mock.calls[0][0];
      expect(spanArg.name).toBe('db.query');
      expect(spanArg.status?.code).toBe(1); // OK
      expect(spanArg.traceId).toEqual(expect.any(String));
      expect(spanArg.spanId).toEqual(expect.any(String));
    });

    it('gives a span its traceparent and links a child to its parent', () => {
      const logger = createLogger();
      const parent = logger.startSpan('page.load');
      const child = logger.startSpan('api.call', undefined, parent);

      child.end();

      expect(parent.traceparent).toBe(`00-${parent.traceId}-${parent.spanId}-01`);
      expect(client.addSpan.mock.calls[0][0]).toMatchObject({
        traceId: parent.traceId,
        parentSpanId: parent.spanId,
        spanId: child.spanId,
      });
    });
  });
});
