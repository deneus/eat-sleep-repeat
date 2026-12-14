import { z } from 'zod';
import { routes } from './routes.js';

function schemaOf(s: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(s, { io: 'input', unrepresentable: 'any', target: 'draft-2020-12' }) as Record<string, unknown>;
  delete json.$schema;
  return json;
}

function toOpenApiPath(p: string): string {
  return p.replace(/:([a-z_]+)/g, '{$1}');
}

const PROBLEM = {
  description: 'Erreur au format application/problem+json',
  content: { 'application/problem+json': { schema: { $ref: '#/components/schemas/Problem' } } },
};

/** Spécification OpenAPI 3.1 générée depuis le registre des routes et les schémas zod. */
export function buildOpenApi(): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {
    '/health': {
      get: {
        tags: ['system'],
        summary: 'Sonde de disponibilité (sans authentification, sans données)',
        security: [],
        responses: { '200': { description: 'OK' }, '503': { description: 'Base indisponible' } },
      },
    },
  };
  for (const r of routes) {
    const path = toOpenApiPath(r.path);
    const parameters: unknown[] = [];
    if (r.params) {
      const props = (schemaOf(r.params).properties ?? {}) as Record<string, unknown>;
      for (const [name, schema] of Object.entries(props)) parameters.push({ name, in: 'path', required: true, schema });
    }
    if (r.query) {
      const js = schemaOf(r.query);
      const props = (js.properties ?? {}) as Record<string, unknown>;
      const required = new Set((js.required as string[] | undefined) ?? []);
      for (const [name, schema] of Object.entries(props)) {
        parameters.push({ name, in: 'query', required: required.has(name), schema });
      }
    }
    const op: Record<string, unknown> = {
      tags: [r.tag],
      summary: r.summary,
      operationId: `${r.method}${r.path.replace(/[/:]+([a-z_])?/g, (_m, c: string | undefined) => (c ? c.toUpperCase() : ''))}`,
      ...(parameters.length ? { parameters } : {}),
      responses: {
        [String(r.successStatus ?? 200)]: {
          description: 'Succès',
          content: {
            'application/json': { schema: { type: 'object' } },
            ...(r.csvResponse ? { 'text/csv': { schema: { type: 'string' } } } : {}),
          },
        },
        '401': PROBLEM,
        '404': PROBLEM,
        '422': PROBLEM,
        '429': PROBLEM,
      },
    };
    if (r.body && r.method !== 'get' && r.method !== 'delete') {
      op.requestBody = {
        required: true,
        content: {
          'application/json': { schema: schemaOf(r.body) },
          ...(r.csv ? { 'text/csv': { schema: { type: 'string', description: 'CSV à colonnes canoniques (voir README)' } } } : {}),
        },
      };
    }
    (paths[path] ??= {})[r.method] = op;
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'eat-sleep-repeat',
      version: '0.1.0',
      description:
        "API REST (source de vérité). Jour = date locale Europe/Amsterdam. Nuit rattachée à la date du réveil. Export : ligne J = jour J + nuit J -> J+1.",
    },
    servers: [{ url: '/api/v1' }],
    security: [{ bearer: [] }],
    components: {
      securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } },
      schemas: {
        Problem: {
          type: 'object',
          properties: {
            type: { type: 'string' },
            title: { type: 'string' },
            status: { type: 'integer' },
            detail: { type: 'string' },
            instance: { type: 'string' },
            errors: {
              type: 'array',
              items: {
                type: 'object',
                properties: { field: { type: 'string' }, message: { type: 'string' }, expected: { type: 'string' } },
                required: ['field', 'message'],
              },
            },
          },
          required: ['title', 'status'],
        },
      },
    },
    paths,
  };
}
