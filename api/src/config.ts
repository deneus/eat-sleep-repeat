import { z } from 'zod';
import { parseTokenKey } from './google/crypto.js';
import type { GoogleSettings } from './google/settings.js';

const tokenList = z
  .string()
  .transform((s) => s.split(',').map((t) => t.trim()).filter(Boolean))
  .pipe(z.array(z.string().min(32, 'chaque jeton doit faire au moins 32 caractères')).min(1));

const ConfigSchema = z
  .object({
    DATABASE_URL: z.string().min(1),
    PORT: z.coerce.number().int().positive().default(3000),
    HOST: z.string().default('0.0.0.0'),
    APP_TIMEZONE: z.string().default('Europe/Amsterdam'),
    /** Jetons Bearer de l'API REST, séparés par des virgules (plusieurs = rotation). */
    API_TOKENS: tokenList,
    /** Jetons Bearer du serveur MCP (en-tête envoyé par le connecteur claude.ai). */
    MCP_TOKENS: tokenList,
    /** Valeur de "trust proxy" d'Express (1 = un reverse proxy devant : le nginx de l'hôte). */
    TRUST_PROXY: z.string().default('1'),
    RATE_LIMIT_PER_MIN: z.coerce.number().int().positive().default(300),
    AUTH_FAILURES_PER_15MIN: z.coerce.number().int().positive().default(20),
    /** Import Google Health : inerte tant que ces trois variables ne sont pas toutes renseignées. */
    GOOGLE_CLIENT_ID: z.string().trim().optional(),
    GOOGLE_CLIENT_SECRET: z.string().trim().optional(),
    GOOGLE_TOKEN_KEY: z.string().trim().optional(),
    GOOGLE_REDIRECT_URI: z.string().url().default('http://127.0.0.1:8765/callback'),
    GOOGLE_SYNC_DAYS: z.coerce.number().int().min(1).max(90).default(10),
    GOOGLE_SYNC_INTERVAL_MIN: z.coerce.number().int().min(0).max(1440).default(60),
    GOOGLE_API_BASE_URL: z.string().url().default('https://health.googleapis.com'),
    GOOGLE_TOKEN_URL: z.string().url().default('https://oauth2.googleapis.com/token'),
    GOOGLE_AUTH_URL: z.string().url().default('https://accounts.google.com/o/oauth2/v2/auth'),
    MIGRATE_ON_START: z
      .enum(['true', 'false'])
      .default('true')
      .transform((v) => v === 'true'),
  })
  .superRefine((c, ctx) => {
    const google = [c.GOOGLE_CLIENT_ID, c.GOOGLE_CLIENT_SECRET, c.GOOGLE_TOKEN_KEY].filter(Boolean).length;
    if (google !== 0 && google !== 3) {
      ctx.addIssue({
        code: 'custom',
        path: ['GOOGLE_CLIENT_ID'],
        message: 'GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET et GOOGLE_TOKEN_KEY vont ensemble : toutes les trois ou aucune',
      });
    }
    if (c.GOOGLE_TOKEN_KEY) {
      try {
        parseTokenKey(c.GOOGLE_TOKEN_KEY);
      } catch (err) {
        ctx.addIssue({ code: 'custom', path: ['GOOGLE_TOKEN_KEY'], message: (err as Error).message });
      }
    }
    const overlap = c.API_TOKENS.filter((t) => c.MCP_TOKENS.includes(t));
    if (overlap.length > 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['MCP_TOKENS'],
        message: 'MCP_TOKENS et API_TOKENS doivent être différents',
      });
    }
  });

export type Config = z.infer<typeof ConfigSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = ConfigSchema.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Configuration invalide :\n${lines.join('\n')}`);
  }
  return parsed.data;
}

/** Réglages Google tirés de la configuration ; null si l'import n'est pas configuré. */
export function googleSettingsFrom(c: Config): GoogleSettings | null {
  if (!c.GOOGLE_CLIENT_ID || !c.GOOGLE_CLIENT_SECRET || !c.GOOGLE_TOKEN_KEY) return null;
  return {
    clientId: c.GOOGLE_CLIENT_ID,
    clientSecret: c.GOOGLE_CLIENT_SECRET,
    tokenKey: parseTokenKey(c.GOOGLE_TOKEN_KEY),
    redirectUri: c.GOOGLE_REDIRECT_URI,
    apiBaseUrl: c.GOOGLE_API_BASE_URL.replace(/\/$/, ''),
    tokenUrl: c.GOOGLE_TOKEN_URL,
    authUrl: c.GOOGLE_AUTH_URL,
    syncDays: c.GOOGLE_SYNC_DAYS,
    syncIntervalMin: c.GOOGLE_SYNC_INTERVAL_MIN,
  };
}
