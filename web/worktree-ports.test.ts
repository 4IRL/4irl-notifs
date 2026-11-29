import { describe, expect, it } from 'vitest';
import { webPorts } from './worktree-ports.ts';

const DEFAULTS = {
  apiPort: 8091,
  webPort: 5173,
  e2ePort: 4173,
  deliveryPort: 8300,
  appsOffE2ePort: 4273,
};

describe('webPorts', () => {
  it('returns defaults with no file and empty env', () => {
    expect(webPorts({ fileText: null, env: {} })).toEqual(DEFAULTS);
  });

  it('file overrides defaults per key', () => {
    const fileText = 'WEB_PORT=5300\nAPI_PORT=8100\n';
    expect(webPorts({ fileText, env: {} })).toEqual({
      apiPort: 8100,
      webPort: 5300,
      e2ePort: 4173,
      deliveryPort: 8300,
      appsOffE2ePort: 4273,
    });
  });

  it('resolves DELIVERY_PORT from file, with env overriding file', () => {
    expect(webPorts({ fileText: 'DELIVERY_PORT=8310\n', env: {} }).deliveryPort).toBe(8310);
    expect(
      webPorts({ fileText: 'DELIVERY_PORT=8310\n', env: { DELIVERY_PORT: '8320' } }).deliveryPort,
    ).toBe(8320);
  });

  it('env overrides file per key', () => {
    const fileText = 'WEB_PORT=5300\nAPI_PORT=8100\nE2E_PORT=4300\n';
    expect(webPorts({ fileText, env: { WEB_PORT: '5400' } })).toEqual({
      apiPort: 8100,
      webPort: 5400,
      e2ePort: 4300,
      deliveryPort: 8300,
      appsOffE2ePort: 4400,
    });
  });

  it('skips comment and blank lines', () => {
    const fileText = '# comment\n\n  \nE2E_PORT=4300\n# WEB_PORT=1\n';
    expect(webPorts({ fileText, env: {} })).toEqual({
      ...DEFAULTS,
      e2ePort: 4300,
      appsOffE2ePort: 4400,
    });
  });

  it('defaults the Apps-off port to e2ePort + 100, also when E2E_PORT is overridden', () => {
    expect(webPorts({ fileText: null, env: {} }).appsOffE2ePort).toBe(4273);
    expect(webPorts({ fileText: null, env: { E2E_PORT: '4350' } }).appsOffE2ePort).toBe(4450);
  });

  it('resolves E2E_APPS_OFF_PORT from env and from file, env over file', () => {
    expect(webPorts({ fileText: null, env: { E2E_APPS_OFF_PORT: '4900' } }).appsOffE2ePort).toBe(
      4900,
    );
    expect(webPorts({ fileText: 'E2E_APPS_OFF_PORT=4901\n', env: {} }).appsOffE2ePort).toBe(4901);
    expect(
      webPorts({ fileText: 'E2E_APPS_OFF_PORT=4901\n', env: { E2E_APPS_OFF_PORT: '4902' } })
        .appsOffE2ePort,
    ).toBe(4902);
  });

  it('throws on an invalid E2E_APPS_OFF_PORT', () => {
    expect(() => webPorts({ fileText: null, env: { E2E_APPS_OFF_PORT: 'abc' } })).toThrow(
      /E2E_APPS_OFF_PORT.*abc/,
    );
    expect(() => webPorts({ fileText: 'E2E_APPS_OFF_PORT=0\n', env: {} })).toThrow(
      /E2E_APPS_OFF_PORT/,
    );
  });

  it('treats an empty-string env value as unset', () => {
    const fileText = 'WEB_PORT=5300\n';
    expect(webPorts({ fileText, env: { WEB_PORT: '', API_PORT: '' } })).toEqual({
      ...DEFAULTS,
      webPort: 5300,
    });
  });

  it.each(['abc', '80.5', '0', '65536'])('throws on invalid file value %s', (value) => {
    expect(() => webPorts({ fileText: `WEB_PORT=${value}\n`, env: {} })).toThrow(
      new RegExp(`WEB_PORT.*${value.replace('.', '\\.')}`),
    );
  });

  it.each(['abc', '80.5', '0', '65536'])('throws on invalid env value %s', (value) => {
    expect(() => webPorts({ fileText: null, env: { API_PORT: value } })).toThrow(
      new RegExp(`API_PORT.*${value.replace('.', '\\.')}`),
    );
  });
});
