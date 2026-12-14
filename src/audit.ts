import type { DbClient } from './db.js';

/** Qui agit, par quel canal, avec quel outil ou quelle route. */
export interface Ctx {
  actor: string;
  channel: 'api' | 'mcp' | 'script';
  /** Nom de l'outil MCP ou "METHOD /route". */
  action: string;
}

export const scriptCtx = (action: string): Ctx => ({ actor: 'script', channel: 'script', action });

export async function audit(
  client: DbClient,
  ctx: Ctx,
  entity: string,
  entityId: string | number | null,
  payload: unknown,
): Promise<void> {
  await client.query(
    `INSERT INTO audit_log (actor, channel, action, entity, entity_id, payload)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
    [ctx.actor, ctx.channel, ctx.action, entity, entityId === null ? null : String(entityId), JSON.stringify(payload ?? null)],
  );
}
