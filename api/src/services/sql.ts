import type { DbClient } from '../db.js';
import { ident } from '../db.js';

export type Row = Record<string, unknown>;

/** Retire les colonnes internes avant de renvoyer un enregistrement. */
export function clean<T extends Row>(row: T): T {
  const { deleted_at: _d, inserted: _i, ...rest } = row as Row;
  return rest as T;
}

function param(value: unknown, isJson: boolean): unknown {
  if (value === undefined) return null;
  return isJson && value !== null ? JSON.stringify(value) : value;
}

/**
 * Upsert partiel sur une clé unique : seules les colonnes présentes dans `fields`
 * sont écrites ; une colonne absente garde sa valeur, une colonne à null est vidée.
 * Un enregistrement supprimé logiquement est réactivé.
 */
export async function partialUpsert(
  c: DbClient,
  table: string,
  keyCol: string,
  keyVal: unknown,
  fields: Row,
  jsonCols: readonly string[] = [],
  /** Colonne JSONB fusionnée (ancien || nouveau) au lieu d'être remplacée, ex. field_times. */
  merge?: { col: string; value: Record<string, unknown> },
): Promise<Row & { inserted: boolean }> {
  const cols = Object.keys(fields).filter((k) => fields[k] !== undefined);
  const insertCols = [keyCol, ...cols];
  const params = [keyVal, ...cols.map((k) => param(fields[k], jsonCols.includes(k)))];
  const placeholders = insertCols.map((col, i) => `$${i + 1}${jsonCols.includes(col) ? '::jsonb' : ''}`);
  const updates = [...cols.map((col) => `${ident(col)} = EXCLUDED.${ident(col)}`), 'deleted_at = NULL'];
  if (merge) {
    insertCols.push(merge.col);
    params.push(JSON.stringify(merge.value));
    placeholders.push(`$${params.length}::jsonb`);
    updates.push(`${ident(merge.col)} = ${ident(table)}.${ident(merge.col)} || EXCLUDED.${ident(merge.col)}`);
  }
  const sql = `INSERT INTO ${ident(table)} (${insertCols.map(ident).join(', ')})
               VALUES (${placeholders.join(', ')})
               ON CONFLICT (${ident(keyCol)}) DO UPDATE SET ${updates.join(', ')}
               RETURNING *, (xmax = 0) AS inserted`;
  const res = await c.query(sql, params);
  return res.rows[0] as Row & { inserted: boolean };
}

/** UPDATE partiel par id (enregistrements non supprimés). Renvoie null si introuvable. */
export async function partialUpdate(
  c: DbClient,
  table: string,
  id: number,
  fields: Row,
  jsonCols: readonly string[] = [],
): Promise<Row | null> {
  const cols = Object.keys(fields).filter((k) => fields[k] !== undefined);
  if (cols.length === 0) {
    const res = await c.query(`SELECT * FROM ${ident(table)} WHERE id = $1 AND deleted_at IS NULL`, [id]);
    return (res.rows[0] as Row) ?? null;
  }
  const sets = cols.map((col, i) => `${ident(col)} = $${i + 2}${jsonCols.includes(col) ? '::jsonb' : ''}`);
  const params = [id, ...cols.map((k) => param(fields[k], jsonCols.includes(k)))];
  const res = await c.query(
    `UPDATE ${ident(table)} SET ${sets.join(', ')} WHERE id = $1 AND deleted_at IS NULL RETURNING *`,
    params,
  );
  return (res.rows[0] as Row) ?? null;
}

export async function softDelete(c: DbClient, table: string, id: number): Promise<Row | null> {
  const res = await c.query(
    `UPDATE ${ident(table)} SET deleted_at = now() WHERE id = $1 AND deleted_at IS NULL RETURNING *`,
    [id],
  );
  return (res.rows[0] as Row) ?? null;
}

/** Échappe %, _ et \ pour un motif LIKE. */
export function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (m) => `\\${m}`);
}
