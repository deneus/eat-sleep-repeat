import { audit, type Ctx } from '../audit.js';
import { query, tx, type DbClient } from '../db.js';
import { badRequest, notFound } from '../errors.js';
import { DEFAULT_LIMIT, decodeCursor, toPage, type Page } from '../pagination.js';
import { ActivityCreate, ActivityPatch, Id } from '../schemas.js';
import { localDay, normalizeTimestamp, parseTimestamp, resolveTime } from '../time.js';
import { RangeQuery } from './daily.js';
import { clean, partialUpdate, softDelete, type Row } from './sql.js';

const COLS = `id, started_at, day, ended_at, duration_min, type, stimulation, description, notes, time_source,
              created_at, updated_at`;

export type Activity = Row & {
  id: number;
  started_at: string;
  day: string;
  ended_at: string | null;
  duration_min: number | null;
  type: string;
  stimulation: string | null;
};

function checkEnd(started: string, ended: string | null | undefined) {
  if (ended && parseTimestamp(ended) <= parseTimestamp(started)) {
    throw badRequest('La fin doit suivre le début.', [{ field: 'ended_at', message: `Fin (${ended}) avant ou égale au début (${started})` }]);
  }
}

export async function createActivity(ctx: Ctx, input: unknown): Promise<Activity> {
  const a = ActivityCreate.parse(input);
  return tx(async (c) => {
    const { at: startedAt, source } = resolveTime(a.started_at, a.time_source);
    const endedAt = a.ended_at ? normalizeTimestamp(a.ended_at) : null;
    checkEnd(startedAt, endedAt);
    const [row] = await query<Activity>(
      `INSERT INTO activities (started_at, day, ended_at, duration_min, type, stimulation, description, notes, time_source)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING ${COLS}`,
      [startedAt, localDay(startedAt), endedAt, a.duration_min ?? null, a.type, a.stimulation ?? null, a.description ?? null, a.notes ?? null, source],
      c,
    );
    await audit(c, ctx, 'activity', row!.id, a);
    return row!;
  });
}

export async function updateActivity(ctx: Ctx, idInput: unknown, input: unknown): Promise<Activity> {
  const id = Id.parse(idInput);
  const patch = ActivityPatch.parse(input);
  return tx(async (c) => {
    const [current] = await query<Activity>(`SELECT ${COLS} FROM activities WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [id], c);
    if (!current) throw notFound('Activité', id);
    const fields: Row = { ...patch };
    if (patch.started_at !== undefined) {
      fields.started_at = normalizeTimestamp(patch.started_at);
      fields.day = localDay(fields.started_at as string);
      fields.time_source = patch.time_source ?? 'chat';
    }
    if (typeof patch.ended_at === 'string') fields.ended_at = normalizeTimestamp(patch.ended_at);
    checkEnd(
      (fields.started_at as string | undefined) ?? current.started_at,
      'ended_at' in fields ? (fields.ended_at as string | null) : current.ended_at,
    );
    const row = await partialUpdate(c, 'activities', id, fields);
    if (!row) throw notFound('Activité', id);
    await audit(c, ctx, 'activity', id, patch);
    return clean(row) as Activity;
  });
}

export async function deleteActivity(ctx: Ctx, idInput: unknown): Promise<{ id: number; deleted: true }> {
  const id = Id.parse(idInput);
  return tx(async (c) => {
    const row = await softDelete(c, 'activities', id);
    if (!row) throw notFound('Activité', id);
    await audit(c, ctx, 'activity', id, { deleted: true });
    return { id, deleted: true as const };
  });
}

export async function listActivities(input: unknown): Promise<Page<Activity>> {
  const q = RangeQuery.parse(input);
  const limit = q.limit ?? DEFAULT_LIMIT;
  const params: unknown[] = [q.from, q.to];
  let cursorSql = '';
  if (q.cursor) {
    const [startedAt, id] = decodeCursor(q.cursor);
    params.push(startedAt, id);
    cursorSql = 'AND (started_at, id) > ($3::timestamptz, $4)';
  }
  params.push(limit + 1);
  const rows = await query<Activity>(
    `SELECT ${COLS} FROM activities WHERE deleted_at IS NULL AND day BETWEEN $1 AND $2 ${cursorSql}
     ORDER BY started_at, id LIMIT $${params.length}`,
    params,
  );
  return toPage(rows, limit, (r) => r.started_at);
}

export async function activitiesForDays(from: string, to: string, c?: DbClient): Promise<Activity[]> {
  return query<Activity>(
    `SELECT ${COLS} FROM activities WHERE deleted_at IS NULL AND day BETWEEN $1 AND $2 ORDER BY started_at, id`,
    [from, to],
    c,
  );
}
