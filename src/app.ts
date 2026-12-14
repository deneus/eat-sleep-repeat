import { createMcpHandler } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import express, { type NextFunction, type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import { z } from 'zod';
import { routes, type HandlerResult } from './api/routes.js';
import { buildOpenApi } from './api/openapi.js';
import { TokenVerifier, requireBearer } from './auth.js';
import type { Config } from './config.js';
import { query } from './db.js';
import { AppError, toAppError } from './errors.js';
import { buildMcpServer } from './mcp/server.js';

type AppConfig = Pick<Config, 'API_TOKENS' | 'MCP_TOKENS' | 'TRUST_PROXY' | 'RATE_LIMIT_PER_MIN' | 'AUTH_FAILURES_PER_15MIN'>;

function log(fields: Record<string, unknown>) {
  if (process.env.NODE_ENV === 'test') return;
  console.log(JSON.stringify({ time: new Date().toISOString(), ...fields }));
}

function problem(res: Response, err: AppError, instance: string) {
  res.status(err.status).type('application/problem+json').json(err.toProblem(instance));
}

function trustProxyValue(v: string): boolean | number | string {
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (/^\d+$/.test(v)) return Number(v);
  return v;
}

export function buildApp(config: AppConfig): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', trustProxyValue(config.TRUST_PROXY));
  app.use(helmet({ contentSecurityPolicy: { directives: { defaultSrc: ["'none'"] } } }));

  // Journal d'accès (sans corps de requête : données de santé).
  app.use((req, res, next) => {
    const start = process.hrtime.bigint();
    res.on('finish', () => {
      log({
        msg: 'request',
        method: req.method,
        path: req.path,
        status: res.statusCode,
        ms: Number((process.hrtime.bigint() - start) / 1_000_000n),
        actor: req.actor,
        ip: req.ip,
      });
    });
    next();
  });

  // Sonde : publique, ne renvoie aucune donnée.
  const health = async (_req: Request, res: Response) => {
    try {
      await query('SELECT 1');
      res.json({ status: 'ok' });
    } catch {
      res.status(503).json({ status: 'unavailable' });
    }
  };
  app.get('/health', health);
  app.get('/api/v1/health', health);

  // Limitation de débit : globale, et stricte sur les échecs d'authentification.
  const limiter = rateLimit({
    windowMs: 60_000,
    limit: config.RATE_LIMIT_PER_MIN,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (req, res) => problem(res, new AppError(429, 'Trop de requêtes', 'Limite de débit atteinte, réessayer dans une minute.'), req.originalUrl),
  });
  const authFailures = rateLimit({
    windowMs: 15 * 60_000,
    limit: config.AUTH_FAILURES_PER_15MIN,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    requestWasSuccessful: (_req, res) => res.statusCode !== 401,
    skipSuccessfulRequests: true,
    handler: (req, res) => problem(res, new AppError(429, 'Trop d\'échecs d\'authentification', 'Réessayer plus tard.'), req.originalUrl),
  });

  const apiVerifier = new TokenVerifier(config.API_TOKENS, 'api');
  const mcpVerifier = new TokenVerifier(config.MCP_TOKENS, 'mcp');

  // API REST ------------------------------------------------------------------------
  const api = express.Router();
  api.use(limiter, authFailures, requireBearer(apiVerifier, 'api'));
  api.use(express.json({ limit: '5mb', type: ['application/json', 'application/*+json'] }));
  api.use(express.text({ limit: '10mb', type: ['text/csv'] }));

  const openapi = buildOpenApi();
  api.get('/openapi.json', (_req, res) => res.json(openapi));

  for (const route of routes) {
    api[route.method](route.path, async (req: Request, res: Response) => {
      const params = route.params ? route.params.parse(req.params) : {};
      const contentType = String(req.headers['content-type'] ?? '');
      if (route.method !== 'get' && route.method !== 'delete' && route.body) {
        const isCsv = /^text\/csv\b/i.test(contentType);
        if (!(/^application\/(.+\+)?json\b/i.test(contentType) || (route.csv && isCsv))) {
          throw new AppError(415, 'Type de contenu non supporté', route.csv ? 'Envoyer application/json ou text/csv.' : 'Envoyer application/json.');
        }
      }
      const result = await route.handler({
        params: params as Record<string, string>,
        query: { ...(req.query as Record<string, unknown>) },
        body: req.body,
        contentType,
        ctx: { actor: req.actor ?? 'api:unknown', channel: 'api', action: `${route.method.toUpperCase()} ${route.path}` },
      });
      const r = result as HandlerResult;
      if (r && typeof r === 'object' && 'raw' in r && r.raw) {
        res.type(r.raw.contentType);
        if (r.raw.filename) res.attachment(r.raw.filename);
        res.status(r.status ?? 200).send(r.body);
        return;
      }
      res.status(route.successStatus ?? 200).json(result);
    });
  }
  app.use('/api/v1', api);

  // Serveur MCP (Streamable HTTP, sans état) -----------------------------------------
  const mcpHandler = createMcpHandler((c) => buildMcpServer(c.authInfo?.clientId ?? 'mcp:unknown'), {
    legacy: 'stateless',
    onerror: (err) => log({ level: 'error', msg: 'mcp error', err: err.message }),
  });
  const mcpNode = toNodeHandler(mcpHandler, {
    onerror: (err) => log({ level: 'error', msg: 'mcp adapter error', err: err.message }),
  });
  app.all('/mcp', limiter, authFailures, requireBearer(mcpVerifier, 'mcp'), (req: Request, res: Response) => {
    // Identité transmise au serveur MCP (pass-through authInfo du SDK).
    (req as Request & { auth?: unknown }).auth = { token: 'redacted', clientId: req.actor, scopes: [] };
    void mcpNode(req, res);
  });

  // 404 et erreurs ----------------------------------------------------------------------
  app.use((req, res) => problem(res, new AppError(404, 'Introuvable', `Aucune route ${req.method} ${req.path}.`), req.originalUrl));

  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    let appErr: AppError;
    const e = err as { type?: string; status?: number; message?: string };
    if (e?.type === 'entity.parse.failed') {
      appErr = new AppError(400, 'JSON invalide', 'Le corps de la requête n\'est pas un JSON valide.');
    } else if (e?.type === 'entity.too.large') {
      appErr = new AppError(413, 'Corps trop volumineux', 'Découper l\'envoi.');
    } else if (err instanceof z.ZodError || err instanceof AppError) {
      appErr = toAppError(err);
    } else {
      appErr = toAppError(err);
    }
    if (appErr.status >= 500) {
      log({ level: 'error', msg: 'unhandled', err: (err as Error)?.message, stack: (err as Error)?.stack });
    }
    if (res.headersSent) return;
    problem(res, appErr, req.originalUrl);
  });

  return app;
}
