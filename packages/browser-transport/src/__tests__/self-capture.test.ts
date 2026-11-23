import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'bun:test';

import { consoleDependencies, interceptConsole, stopInterceptConsole } from '../console.js';

describe('console network capture ignores its own endpoint', () => {
  let startNetworkCapture: MockInstance<typeof consoleDependencies.startNetworkCapture>;

  beforeEach(() => {
    startNetworkCapture = vi
      .spyOn(consoleDependencies, 'startNetworkCapture')
      .mockImplementation(() => {});
    vi.spyOn(consoleDependencies, 'stopNetworkCapture').mockImplementation(() => {});
  });

  afterEach(() => {
    stopInterceptConsole();
    vi.restoreAllMocks();
  });

  const ignored = () => startNetworkCapture.mock.calls[0][0].ignoreNetworkUrls;

  it('ignores the default endpoint when none is passed', () => {
    interceptConsole({ captureFetch: true, passthrough: true });
    expect(ignored()).toContain('http://localhost:4000');
  });

  it('keeps user ignore patterns and still adds the endpoint', () => {
    interceptConsole({
      captureFetch: true,
      endpoint: 'http://logs:9000',
      ignoreNetworkUrls: ['/health'],
    });
    expect(ignored()).toEqual(['/health', 'http://logs:9000']);
  });
});
