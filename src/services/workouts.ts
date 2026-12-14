import { audit, type Ctx } from '../audit.js';
import { query, tx, type DbClient } from '../db.js';
import { AppError, notFound } from '../errors.js';
import { DEFAULT_LIMIT, decodeCursor, toPage, type Page } from '../pagination.js';
import { Id, Timestamp, WorkoutCreate, WorkoutPatch } from '../schemas.js';

/** Ligne d'import : l'heure de début est obligatoire (clé naturelle d'idempotence). */
export const WorkoutImportRow = WorkoutCreate.extend({ started_at: Timestamp });
import { localDay, normalizeTimestamp, resolveTime } from '../time.js';
import { RangeQuery } from './daily.js';
import { clean, partialUpdate, softDelete, type Row } from './sql.js';

const COLS = `id, started_at, day, type, duration_min, intensity, avg_hr, calories, notes, source, time_source,
              created_at, updated_at`;

export type Workout = Row & { id: number; started_at: string; day: string };

export async function createWorkout(ctx: Ctx, input: unknown): Promise<Workout> {
  const w = WorkoutCreate.parse(input);
  return tx(async (c) => {
    const { at: startedAt, source: timeSource } = resolveTime(w.started_at, w.time_source);
    // Une séance supprimée à la même heure (même source) est réactivée et remplacée ;
    // une séance active à la même heure est un doublon : 409.
    const [row] = await query<Workout>(
      `INSERT INTO workouts (started_at, day, type, duration_min, intensity, avg_hr, calories, notes, source, time_source)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (source, started_at) DO UPDATE SET
         type = EXCLUDED.type, duration_min = EXCLUDED.duration_min, intensity = EXCLUDED.intensity,
         avg_hr = EXCLUDED.avg_hr, calories = EXCLUDED.calories, notes = EXCLUDED.notes,
         time_source = EXCLUDED.time_source, deleted_at = NULL
       WHERE workouts.deleted_at IS NOT NULL
       RETURNING ${COLS}`,
      [startedAt, localDay(startedAt), w.type, w.duration_min, w.intensity, w.avg_hr ?? null, w.calories ?? null, w.notes ?? null, w.source ?? 'manual', timeSource],
      c,
    );
    if (!row) {
      throw new AppError(409, 'Conflit', 'Une séance de même source existe déjà à cette heure exacte. Utiliser update_workout.', [
        { field: 'started_at', message: 'Doublon (source, started_at)' },
      ]);
    }
    await audit(c, ctx, 'workout', row.id, w);
    return row;
  });
}

/**
 * Upsert pour les imports : clé naturelle (source, started_at). Rejouer un import
 * met à jour la séance existante au lieu d'en créer une nouvelle. Une séance
 * supprimée manuellement le reste.
 */
export async function upsertWorkoutImport(ctx: Ctx, input: unknown, c: DbClient): Promise<Workout & { created: boolean }> {
  const w = WorkoutImportRow.parse(input);
  const startedAt = normalizeTimestamp(w.started_at);
  const [row] = await query<Workout & { created: boolean }>(
    `INSERT INTO workouts (started_at, day, type, duration_min, intensity, avg_hr, calories, notes, source, time_source)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'import')
     ON CONFLICT (source, started_at) DO UPDATE SET
       type = EXCLUDED.type, duration_min = EXCLUDED.duration_min, intensity = EXCLUDED.intensity,
       avg_hr = EXCLUDED.avg_hr, calories = EXCLUDED.calories, notes = EXCLUDED.notes
     RETURNING ${COLS}, (xmax = 0) AS created`,
    [startedAt, localDay(startedAt), w.type, w.duration_min, w.intensity, w.avg_hr ?? null, w.calories ?? null, w.notes ?? null, w.source ?? 'import_health'],
    c,
  );
  await audit(c, ctx, 'workout', row!.id, w);
  return row!;
}

export async function getWorkout(idInput: unknown): Promise<Workout> {
  const id = Id.parse(idInput);
  const [row] = await query<Workout>(`SELECT ${COLS} FROM workouts WHERE id = $1 AND deleted_at IS NULL`, [id]);
  if (!row) throw notFound('Séance', id);
  return row;
}

export async function listWorkouts(input: unknown): Promise<Page<Workout>> {
  const q = RangeQuery.parse(input);
  const limit = q.limit ?? DEFAULT_LIMIT;
  const params: unknown[] = [q.from, q.to];
  let cursorSql = '';
  if (q.cursor) {
    const [startedAt, id] = decodeCursor(q.cursor);
    params.push(startedAt, id);
    cursorSql = `AND (started_at, id) > ($3::timestamptz, $4)`;
  }
  params.push(limit + 1);
  const rows = await query<Workout>(
    `SELECT ${COLS} FROM workouts WHERE deleted_at IS NULL AND day BETWEEN $1 AND $2 ${cursorSql}
     ORDER BY started_at, id LIMIT $${params.length}`,
    params,
  );
  return toPage(rows, limit, (r) => r.started_at);
}

export async function updateWorkout(ctx: Ctx, idInput: unknown, input: unknown): Promise<Workout> {
  const id = Id.parse(idInput);
  const patch = WorkoutPatch.parse(input);
  return tx(async (c) => {
    const fields: Row = { ...patch };
    if (patch.started_at !== undefined) {
      fields.started_at = normalizeTimestamp(patch.started_at);
      fields.day = localDay(fields.started_at as string);
      fields.time_source = patch.time_source ?? 'chat';
    }
    const row = await partialUpdate(c, 'workouts', id, fields);
    if (!row) throw notFound('Séance', id);
    await audit(c, ctx, 'workout', id, patch);
    return clean(row) as Workout;
  });
}

export async function deleteWorkout(ctx: Ctx, idInput: unknown): Promise<{ id: number; deleted: true }> {
  const id = Id.parse(idInput);
  return tx(async (c) => {
    const row = await softDelete(c, 'workouts', id);
    if (!row) throw notFound('Séance', id);
    await audit(c, ctx, 'workout', id, { deleted: true });
    return { id, deleted: true as const };
  });
}

export async function workoutsForDays(from: string, to: string, c?: DbClient): Promise<Workout[]> {
  return query<Workout>(
    `SELECT ${COLS} FROM workouts WHERE deleted_at IS NULL AND day BETWEEN $1 AND $2 ORDER BY started_at, id`,
    [from, to],
    c,
  );
}
