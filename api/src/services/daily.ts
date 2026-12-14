/**
 * Données indexées par date : nuits, BiPAP, facteurs journaliers.
 * Toutes les écritures sont des upserts partiels idempotents.
 */
import { z } from 'zod';
import { audit, type Ctx } from '../audit.js';
import { query, tx, type DbClient } from '../db.js';
import { badRequest, type FieldError } from '../errors.js';
import { DEFAULT_LIMIT, decodeCursor, toPage, type Page } from '../pagination.js';
import { BipapFields, Day, FactorsFields, NightFields } from '../schemas.js';
import { addDays, localDay, normalizeTimestamp, parseTimestamp, resolveTime, startOfLocalDay, type TimeSource } from '../time.js';
import { clean, partialUpsert, type Row } from './sql.js';

export type DatedRow = Row & { id: number };

const NIGHT_COLS = `id, wake_date, bedtime, wake_time, sleep_duration_min, readiness_score, sleep_score,
  deep_min, rem_min, light_min, awake_min, resting_hr, hrv_ms, hr_sleep_avg, spo2_avg, skin_temp_delta,
  external_awakenings, respiratory_rate, time_in_bed_min, hrv_entropy, awake_count, full_awakenings,
  sleep_score_estimated, notes, source, recorded_at, time_source, field_times, created_at, updated_at`;
const BIPAP_COLS = `id, wake_date, usage_min, ahi, leak_avg, leak_p95, pressure_avg, events, source, notes,
  recorded_at, time_source, field_times, created_at, updated_at`;
const FACTOR_COLS = `id, day, last_caffeine_at, caffeine_total_mg, nasal_congestion_evening, stress_evening,
  mood_evening, screens_late, last_screen_at, bedroom_temp_c, daylight_min, steps, intakes, walk_podcast, notes,
  recorded_at, time_source, field_times, created_at, updated_at`;

// ---------------------------------------------------------------------------
// Horodatage des saisies
// ---------------------------------------------------------------------------

export interface UpsertOpts {
  /** Provenance imposée (imports : "import"). */
  timeSource?: TimeSource;
}

const NOT_DATA = new Set(['recorded_at', 'time_source', 'source']);

/** Heure de la saisie : photo, sinon chat, sinon réception ; écrite sur la ligne et par champ. */
function stampRecord(fields: Row, input: { recorded_at?: string; time_source?: 'photo' | 'chat' }, opts?: UpsertOpts) {
  const t = resolveTime(input.recorded_at, input.time_source);
  const source = opts?.timeSource ?? t.source;
  fields.recorded_at = t.at;
  fields.time_source = source;
  return { at: t.at, source };
}

function fieldTimes(fields: Row, at: string, source: TimeSource): Record<string, { at: string; source: TimeSource }> {
  const out: Record<string, { at: string; source: TimeSource }> = {};
  for (const k of Object.keys(fields)) if (!NOT_DATA.has(k) && fields[k] !== undefined) out[k] = { at, source };
  return out;
}

// ---------------------------------------------------------------------------
// Nuits
// ---------------------------------------------------------------------------

/** Vérifie la cohérence des heures d'une nuit après fusion avec l'existant. */
function checkNightTimes(wakeDate: string, merged: { bedtime?: string | null; wake_time?: string | null }) {
  const errors: FieldError[] = [];
  if (merged.wake_time) {
    if (localDay(merged.wake_time) !== wakeDate) {
      errors.push({
        field: 'wake_time',
        message: `Le réveil doit tomber le ${wakeDate} (heure locale), reçu ${localDay(merged.wake_time)}`,
        expected: `${wakeDate}Thh:mm`,
      });
    }
  }
  if (merged.bedtime) {
    const earliest = startOfLocalDay(addDays(wakeDate, -1));
    if (parseTimestamp(merged.bedtime) < earliest) {
      errors.push({
        field: 'bedtime',
        message: `Le coucher doit être le ${addDays(wakeDate, -1)} ou le ${wakeDate} (heure locale)`,
        expected: `${addDays(wakeDate, -1)}Thh:mm`,
      });
    }
  }
  if (merged.bedtime && merged.wake_time && parseTimestamp(merged.bedtime) >= parseTimestamp(merged.wake_time)) {
    errors.push({ field: 'bedtime', message: 'Le coucher doit précéder le réveil' });
  }
  if (errors.length) throw badRequest('Heures de la nuit incohérentes.', errors);
}

export async function upsertNight(ctx: Ctx, wakeDateInput: unknown, input: unknown, c?: DbClient, opts?: UpsertOpts): Promise<DatedRow & { created: boolean }> {
  const wakeDate = Day.parse(wakeDateInput);
  const n = NightFields.parse(input);
  const fields: Row = { ...n };
  const stamp = stampRecord(fields, n, opts);
  for (const k of ['bedtime', 'wake_time'] as const) {
    if (typeof n[k] === 'string') fields[k] = normalizeTimestamp(n[k]);
  }
  const run = async (client: DbClient) => {
    const [existing] = await query<{ bedtime: string | null; wake_time: string | null }>(
      'SELECT bedtime, wake_time FROM nights WHERE wake_date = $1',
      [wakeDate],
      client,
    );
    checkNightTimes(wakeDate, {
      bedtime: 'bedtime' in fields ? (fields.bedtime as string | null) : existing?.bedtime,
      wake_time: 'wake_time' in fields ? (fields.wake_time as string | null) : existing?.wake_time,
    });
    const row = await partialUpsert(client, 'nights', 'wake_date', wakeDate, fields, [], {
      col: 'field_times',
      value: fieldTimes(fields, stamp.at, stamp.source),
    });
    await audit(client, ctx, 'night', wakeDate, n);
    return { ...clean(row), created: row.inserted } as unknown as DatedRow & { created: boolean };
  };
  return c ? run(c) : tx(run);
}

// ---------------------------------------------------------------------------
// BiPAP
// ---------------------------------------------------------------------------

export async function upsertBipap(ctx: Ctx, wakeDateInput: unknown, input: unknown, c?: DbClient, opts?: UpsertOpts): Promise<DatedRow & { created: boolean }> {
  const wakeDate = Day.parse(wakeDateInput);
  const b = BipapFields.parse(input);
  const fields: Row = { ...b };
  const stamp = stampRecord(fields, b, opts);
  const run = async (client: DbClient) => {
    const row = await partialUpsert(client, 'bipap_nights', 'wake_date', wakeDate, fields, ['events'], {
      col: 'field_times',
      value: fieldTimes(fields, stamp.at, stamp.source),
    });
    await audit(client, ctx, 'bipap_night', wakeDate, b);
    return { ...clean(row), created: row.inserted } as unknown as DatedRow & { created: boolean };
  };
  return c ? run(c) : tx(run);
}

// ---------------------------------------------------------------------------
// Facteurs journaliers
// ---------------------------------------------------------------------------

export async function upsertFactors(ctx: Ctx, dayInput: unknown, input: unknown, c?: DbClient, opts?: UpsertOpts): Promise<DatedRow & { created: boolean }> {
  const day = Day.parse(dayInput);
  const f = FactorsFields.parse(input);
  const { add_intakes: addIntakes, ...rest } = f;
  const fields: Row = { ...rest };
  const stamp = stampRecord(fields, f, opts);
  for (const k of ['last_caffeine_at', 'last_screen_at'] as const) {
    if (typeof f[k] === 'string') fields[k] = normalizeTimestamp(f[k]);
  }
  // Chaque prise a une heure : la sienne, sinon celle de la saisie.
  const norm = (list: NonNullable<typeof f.intakes>) =>
    list.map((i) =>
      i.taken_at
        ? { ...i, taken_at: normalizeTimestamp(i.taken_at), time_source: i.time_source ?? 'chat' }
        : { ...i, taken_at: stamp.at, time_source: stamp.source },
    );
  if (f.intakes) fields.intakes = norm(f.intakes);
  const run = async (client: DbClient) => {
    if (addIntakes?.length) {
      // Ajout : on part de la liste envoyée, sinon de la liste stockée (verrouillée le temps de la transaction).
      let base = fields.intakes as unknown[] | undefined;
      if (!base) {
        const [current] = await query<{ intakes: unknown[] }>(
          'SELECT intakes FROM daily_factors WHERE day = $1 AND deleted_at IS NULL FOR UPDATE',
          [day],
          client,
        );
        base = current?.intakes ?? [];
      }
      fields.intakes = [...base, ...norm(addIntakes)];
    }
    const row = await partialUpsert(client, 'daily_factors', 'day', day, fields, ['intakes'], {
      col: 'field_times',
      value: fieldTimes(fields, stamp.at, stamp.source),
    });
    await audit(client, ctx, 'daily_factors', day, f);
    return { ...clean(row), created: row.inserted } as unknown as DatedRow & { created: boolean };
  };
  return c ? run(c) : tx(run);
}

// ---------------------------------------------------------------------------
// Lectures par période (paginées par date)
// ---------------------------------------------------------------------------

export const RangeQuery = z
  .strictObject({
    from: Day,
    to: Day,
    cursor: z.string().max(500).optional(),
    limit: z.coerce.number().int().min(1).max(400).optional(),
  })
  .refine((q) => q.from <= q.to, { message: 'from doit être <= to', path: ['to'] });

const TABLES = {
  nights: { table: 'nights', key: 'wake_date', cols: NIGHT_COLS },
  bipap: { table: 'bipap_nights', key: 'wake_date', cols: BIPAP_COLS },
  factors: { table: 'daily_factors', key: 'day', cols: FACTOR_COLS },
} as const;

export async function listDated(kind: keyof typeof TABLES, input: unknown): Promise<Page<DatedRow>> {
  const q = RangeQuery.parse(input);
  const { table, key, cols } = TABLES[kind];
  const limit = q.limit ?? DEFAULT_LIMIT;
  const after = q.cursor ? String(decodeCursor(q.cursor)[0]) : null;
  const rows = await query<DatedRow>(
    `SELECT ${cols} FROM ${table}
     WHERE deleted_at IS NULL AND ${key} BETWEEN $1 AND $2 AND ($3::date IS NULL OR ${key} > $3::date)
     ORDER BY ${key} LIMIT $4`,
    [q.from, q.to, after, limit + 1],
  );
  return toPage(rows, limit, (r) => String(r[key]));
}

/** Lecture brute d'une période, sans pagination (usage interne : vues jour et export). */
export async function datedRows(kind: keyof typeof TABLES, from: string, to: string, c?: DbClient): Promise<DatedRow[]> {
  const { table, key, cols } = TABLES[kind];
  return query<DatedRow>(
    `SELECT ${cols} FROM ${table} WHERE deleted_at IS NULL AND ${key} BETWEEN $1 AND $2 ORDER BY ${key}`,
    [from, to],
    c,
  );
}
