import { audit, type Ctx } from '../audit.js';
import { query, tx, type DbClient } from '../db.js';
import { notFound } from '../errors.js';
import { DEFAULT_LIMIT, decodeCursor, toPage, type Page } from '../pagination.js';
import { Id, PracticeCreate, PracticePatch } from '../schemas.js';
import { localDay, normalizeTimestamp, resolveTime } from '../time.js';
import { RangeQuery } from './daily.js';
import { clean, partialUpdate, softDelete, type Row } from './sql.js';

const COLS = `id, done_at, day, type, duration_min, zones, description, notes, time_source, created_at, updated_at`;

export type Practice = Row & { id: number; done_at: string; day: string; type: string; duration_min: number | null };

export async function createPractice(ctx: Ctx, input: unknown): Promise<Practice> {
  const p = PracticeCreate.parse(input);
  return tx(async (c) => {
    const { at: doneAt, source: timeSource } = resolveTime(p.done_at, p.time_source);
    const [row] = await query<Practice>(
      `INSERT INTO practices (done_at, day, type, duration_min, zones, description, notes, time_source)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING ${COLS}`,
      [doneAt, localDay(doneAt), p.type, p.duration_min ?? null, p.zones ?? [], p.description ?? null, p.notes ?? null, timeSource],
      c,
    );
    await audit(c, ctx, 'practice', row!.id, p);
    return row!;
  });
}

export async function updatePractice(ctx: Ctx, idInput: unknown, input: unknown): Promise<Practice> {
  const id = Id.parse(idInput);
  const patch = PracticePatch.parse(input);
  return tx(async (c) => {
    const fields: Row = { ...patch };
    if (patch.done_at !== undefined) {
      fields.done_at = normalizeTimestamp(patch.done_at);
      fields.day = localDay(fields.done_at as string);
      fields.time_source = patch.time_source ?? 'chat';
    }
    const row = await partialUpdate(c, 'practices', id, fields);
    if (!row) throw notFound('Pratique', id);
    await audit(c, ctx, 'practice', id, patch);
    return clean(row) as Practice;
  });
}

export async function deletePractice(ctx: Ctx, idInput: unknown): Promise<{ id: number; deleted: true }> {
  const id = Id.parse(idInput);
  return tx(async (c) => {
    const row = await softDelete(c, 'practices', id);
    if (!row) throw notFound('Pratique', id);
    await audit(c, ctx, 'practice', id, { deleted: true });
    return { id, deleted: true as const };
  });
}

export async function listPractices(input: unknown): Promise<Page<Practice>> {
  const q = RangeQuery.parse(input);
  const limit = q.limit ?? DEFAULT_LIMIT;
  const params: unknown[] = [q.from, q.to];
  let cursorSql = '';
  if (q.cursor) {
    const [doneAt, id] = decodeCursor(q.cursor);
    params.push(doneAt, id);
    cursorSql = 'AND (done_at, id) > ($3::timestamptz, $4)';
  }
  params.push(limit + 1);
  const rows = await query<Practice>(
    `SELECT ${COLS} FROM practices WHERE deleted_at IS NULL AND day BETWEEN $1 AND $2 ${cursorSql}
     ORDER BY done_at, id LIMIT $${params.length}`,
    params,
  );
  return toPage(rows, limit, (r) => r.done_at);
}

export async function practicesForDays(from: string, to: string, c?: DbClient): Promise<Practice[]> {
  return query<Practice>(
    `SELECT ${COLS} FROM practices WHERE deleted_at IS NULL AND day BETWEEN $1 AND $2 ORDER BY done_at, id`,
    [from, to],
    c,
  );
}
