import { describe, expect, it } from 'bun:test';
import { join } from 'path';

const LIMITER = join(import.meta.dir, '../../src/middleware/rate-limiter.ts');

const HEADERS = { 'X-Forwarded-For': '6.6.6.6, 10.0.0.1', 'X-Real-IP': '1.2.3.4' };

/** The address the server sees; the settings are read when it starts. */
function addressSeen(settings: Record<string, string>, headers: Record<string, string>): string {
  const script = `
    const { Hono } = await import('hono');
    const { getClientIp } = await import(${JSON.stringify(LIMITER)});
    const app = new Hono().get('/', (c) => c.text(getClientIp(c)));
    const socket = { requestIP: () => ({ address: '9.9.9.9', family: 'IPv4', port: 1 }) };
    const response = await app.request('/', { headers: ${JSON.stringify(headers)} }, socket);
    console.log(await response.text());
  `;

  const { stdout } = Bun.spawnSync([process.execPath, '-e', script], {
    cwd: import.meta.dir,
    env: { PATH: process.env.PATH ?? '', ...settings },
  });

  return stdout.toString().trim();
}

describe('getClientIp', () => {
  it('ignores the headers unless the proxy is trusted', () => {
    expect(addressSeen({ CLIENT_IP_HEADER: 'X-Real-IP' }, HEADERS)).toBe('9.9.9.9');
  });

  it('reads only the header it is told to, so the other cannot be forged', () => {
    const settings = { TRUST_PROXY: 'true', CLIENT_IP_HEADER: 'X-Real-IP' };

    expect(addressSeen(settings, HEADERS)).toBe('1.2.3.4');
    expect(addressSeen(settings, { 'X-Forwarded-For': '6.6.6.6' })).toBe('9.9.9.9');
  });

  it('reads the usual headers when none is named', () => {
    expect(addressSeen({ TRUST_PROXY: 'true' }, HEADERS)).toBe('6.6.6.6');
  });
});
