import { z } from 'zod';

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
    /** Valeur de "trust proxy" d'Express (1 = un reverse proxy devant, Caddy). */
    TRUST_PROXY: z.string().default('1'),
    RATE_LIMIT_PER_MIN: z.coerce.number().int().positive().default(300),
    AUTH_FAILURES_PER_15MIN: z.coerce.number().int().positive().default(20),
    MIGRATE_ON_START: z
      .enum(['true', 'false'])
      .default('true')
      .transform((v) => v === 'true'),
  })
  .superRefine((c, ctx) => {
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
