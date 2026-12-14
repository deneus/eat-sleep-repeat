import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { buildApp } from '../src/app.js';

// Jetons de test, sans valeur hors de cette suite.
export const API_TOKEN = 'test-api-token-0123456789abcdef0123456789';
export const MCP_TOKEN = 'test-mcp-token-0123456789abcdef0123456789';

export function testApp() {
  return buildApp({
    API_TOKENS: [API_TOKEN],
    MCP_TOKENS: [MCP_TOKEN],
    TRUST_PROXY: 'false',
    RATE_LIMIT_PER_MIN: 100_000,
    AUTH_FAILURES_PER_15MIN: 100_000,
  });
}

export const auth = { Authorization: `Bearer ${API_TOKEN}` };

export async function listen(): Promise<{ server: Server; url: string }> {
  const app = testApp();
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

/** Fourchette pratique pour les tests. */
export const r = (min: number, max: number, best: number) => ({ min, max, best });
