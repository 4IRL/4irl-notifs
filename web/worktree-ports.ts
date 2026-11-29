import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Shared by vite.config.ts and playwright.config.ts so a bare `npm run dev` /
// `npx playwright test` in a worktree gets that worktree's ports without make.
// Precedence per key: defaults < ../.worktree.env < process.env (non-empty).
// Mirrors scripts/ports.mjs loadPorts; deliberately not imported from there so the
// web build stays self-contained.

const DEFAULTS = { API_PORT: 8091, WEB_PORT: 5173, E2E_PORT: 4173, DELIVERY_PORT: 8300 } as const;

type PortKey = keyof typeof DEFAULTS;

interface WebPortsInput {
  fileText?: string | null;
  env?: Record<string, string | undefined>;
}

interface WebPorts {
  apiPort: number;
  webPort: number;
  e2ePort: number;
  deliveryPort: number;
  appsOffE2ePort: number;
}

function parsePort({ key, value }: { key: string; value: string }): number {
  const port = Number(value);
  if (!/^\d+$/.test(value.trim()) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port for ${key}: ${JSON.stringify(value)} (expected integer 1-65535)`);
  }
  return port;
}

function readWorktreeEnv(): string | null {
  try {
    return readFileSync(fileURLToPath(new URL('../.worktree.env', import.meta.url)), 'utf8');
  } catch {
    return null;
  }
}

function parseEnvText(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    const separator = line.indexOf('=');
    if (separator < 1) continue;
    values[line.slice(0, separator).trim()] = line.slice(separator + 1).trim();
  }
  return values;
}

export function webPorts({ fileText, env = process.env }: WebPortsInput = {}): WebPorts {
  const text = fileText === undefined ? readWorktreeEnv() : fileText;
  const fileValues = text === null ? {} : parseEnvText(text);

  const resolve = (key: PortKey): number => {
    const envValue = env[key];
    if (envValue !== undefined && envValue !== '') return parsePort({ key, value: envValue });
    const fileValue = fileValues[key];
    if (fileValue !== undefined && fileValue !== '') return parsePort({ key, value: fileValue });
    return DEFAULTS[key];
  };

  const e2ePort = resolve('E2E_PORT');
  // The Apps-off e2e preview: E2E_APPS_OFF_PORT, else e2ePort + 100 (4273 for the
  // primary clone, 4374-4472 across worktree slots 1-99).
  const appsOffOverride = env.E2E_APPS_OFF_PORT ?? '';
  const appsOffFile = fileValues.E2E_APPS_OFF_PORT ?? '';
  let appsOffE2ePort = e2ePort + 100;
  if (appsOffOverride !== '') {
    appsOffE2ePort = parsePort({ key: 'E2E_APPS_OFF_PORT', value: appsOffOverride });
  } else if (appsOffFile !== '') {
    appsOffE2ePort = parsePort({ key: 'E2E_APPS_OFF_PORT', value: appsOffFile });
  }

  return {
    apiPort: resolve('API_PORT'),
    webPort: resolve('WEB_PORT'),
    e2ePort,
    deliveryPort: resolve('DELIVERY_PORT'),
    appsOffE2ePort,
  };
}
