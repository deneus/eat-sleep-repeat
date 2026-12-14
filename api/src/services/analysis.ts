/**
 * Vue jour, export journalier, statistiques.
 *
 * Règle d'alignement (cœur de l'analyse) : la ligne du jour J contient les repas,
 * le sport et les facteurs du jour J, et la nuit de J vers J+1, soit
 * nights.wake_date = J+1 (et bipap_nights.wake_date = J+1). Le décalage est
 * calendaire (+1 jour), jamais +24 h : il reste juste aux changements d'heure.
 */
import { stringify } from 'csv-stringify/sync';
import { z } from 'zod';
import { AppError } from '../errors.js';
import { moonForNightAfter } from '../moon.js';
import { sumNutrients } from '../nutrients.js';
import { ACTIVITY_TYPES, DEVIATION_TYPES, Day, NUTRIENT_KEYS, PRACTICE_TYPES, SCREEN_TYPES, type Nutrients } from '../schemas.js';
import { addDays, dayRange, daysBetween, minutesBetween, parseTimestamp, startOfLocalDay } from '../time.js';
import { datedRows, type DatedRow } from './daily.js';
import { mealsForDays, type Meal } from './meals.js';
import { workoutsForDays, type Workout } from './workouts.js';
import { practicesForDays, type Practice } from './practices.js';
import { activitiesForDays, type Activity } from './activities.js';
import { getGoogleStatus } from '../google/sync.js';
import type { DateTime } from 'luxon';

export const GOOD_NIGHT_THRESHOLD = 70;

// ---------------------------------------------------------------------------
// Champs calculés
// ---------------------------------------------------------------------------

export interface Derived {
  /** Dernier repas avant le coucher (voir lastMealBeforeBed). */
  last_meal_at: string | null;
  last_meal_to_bed_min: number | null;
  /** Part du dîner dans l'énergie (best) de la journée, 0-1. */
  dinner_share_kcal: number | null;
}

/**
 * Dernier repas avant le coucher de la nuit J -> J+1.
 * Fenêtre : du réveil du jour J (ou 00:00 locale si inconnu) jusqu'au coucher.
 * Une collation à 00:30 avant un coucher à 01:15 compte donc pour la nuit J -> J+1,
 * même si sa date locale (pour les totaux nutritionnels) est J+1.
 */
export function lastMealBeforeBed(
  day: string,
  bedtime: string | null | undefined,
  wakeTimeOfDay: string | null | undefined,
  candidateMeals: Meal[],
): string | null {
  if (!bedtime) return null;
  const bed = parseTimestamp(bedtime);
  const lower = wakeTimeOfDay ? parseTimestamp(wakeTimeOfDay) : startOfLocalDay(day);
  let last: string | null = null;
  for (const m of candidateMeals) {
    const t = parseTimestamp(m.eaten_at);
    if (t >= lower && t <= bed && (!last || t > parseTimestamp(last))) last = m.eaten_at;
  }
  return last;
}

export function dinnerShare(meals: Meal[]): number | null {
  let total = 0;
  let dinner = 0;
  for (const m of meals) {
    const kcal = m.nutrients?.energy_kcal?.best ?? 0;
    total += kcal;
    if (m.meal_type === 'dinner') dinner += kcal;
  }
  return total > 0 ? Math.round((dinner / total) * 1000) / 1000 : null;
}

// ---------------------------------------------------------------------------
// Chargement groupé d'une période
// ---------------------------------------------------------------------------

interface PeriodData {
  meals: Map<string, Meal[]>;
  workouts: Map<string, Workout[]>;
  practices: Map<string, Practice[]>;
  activities: Map<string, Activity[]>;
  factors: Map<string, DatedRow>;
  nights: Map<string, DatedRow>; // clé = wake_date
  bipap: Map<string, DatedRow>; // clé = wake_date
}

function groupBy<T>(rows: T[], key: (r: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const r of rows) {
    const k = key(r);
    const list = m.get(k);
    if (list) list.push(r);
    else m.set(k, [r]);
  }
  return m;
}

async function loadPeriod(from: string, to: string): Promise<PeriodData> {
  // Repas : J+1 inclus pour les collations d'après minuit (dernier repas avant le coucher).
  const [meals, workouts, practices, activities, factors, nights, bipap] = await Promise.all([
    mealsForDays(from, addDays(to, 1)),
    workoutsForDays(from, to),
    // Pratiques : J+1 inclus pour celles d'après minuit (avant le coucher ou pendant la nuit).
    practicesForDays(from, addDays(to, 1)),
    activitiesForDays(from, addDays(to, 1)),
    datedRows('factors', from, to),
    datedRows('nights', from, addDays(to, 1)), // nuit J-1->J (réveil de J) et nuit J->J+1
    datedRows('bipap', addDays(from, 1), addDays(to, 1)),
  ]);
  return {
    meals: groupBy(meals, (m) => m.day),
    workouts: groupBy(workouts, (w) => w.day),
    practices: groupBy(practices, (x) => x.day),
    activities: groupBy(activities, (x) => x.day),
    factors: new Map(factors.map((f) => [String(f.day), f])),
    nights: new Map(nights.map((n) => [String(n.wake_date), n])),
    bipap: new Map(bipap.map((b) => [String(b.wake_date), b])),
  };
}

/**
 * Pratiques corporelles rattachées au jour J :
 * - "day" : du réveil de J (ou 00:00) jusqu'au coucher de la nuit J -> J+1 (ou fin du jour J si coucher inconnu) ;
 * - "night" : pendant la nuit J -> J+1, entre coucher et réveil (ex. acupression lors d'un réveil nocturne).
 */
export function splitPractices(day: string, p: PeriodData): { day: Practice[]; night: Practice[] } {
  const nightAfter = p.nights.get(addDays(day, 1));
  const nightBefore = p.nights.get(day);
  const lower = nightBefore?.wake_time ? parseTimestamp(nightBefore.wake_time as string) : startOfLocalDay(day);
  const bed = nightAfter?.bedtime ? parseTimestamp(nightAfter.bedtime as string) : null;
  const wake = nightAfter?.wake_time ? parseTimestamp(nightAfter.wake_time as string) : null;
  const out = { day: [] as Practice[], night: [] as Practice[] };
  for (const x of [...(p.practices.get(day) ?? []), ...(p.practices.get(addDays(day, 1)) ?? [])]) {
    const t = parseTimestamp(x.done_at);
    if (bed && wake && t >= bed && t <= wake) out.night.push(x);
    else if (t >= lower && (bed ? t < bed : x.day === day)) out.day.push(x);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Soirée : de 20h au coucher
// ---------------------------------------------------------------------------

export const EVENING_START_HOUR = 20;
/** Sans heure de coucher connue, la soirée s'arrête à 4h du matin. */
const EVENING_FALLBACK_END_HOUR = 4;

export interface EveningSegment {
  activity: Activity;
  /** Minutes passées dans la soirée (null si la durée est inconnue). */
  evening_min: number | null;
  /** true si la fin a été déduite (activité suivante ou coucher) faute de fin ou de durée. */
  end_estimated: boolean;
  end: string | null;
}

export interface Evening {
  start: string;
  end: string;
  end_is_bedtime: boolean;
  segments: EveningSegment[];
}

/**
 * Activités de la soirée du jour J : de J 20:00 jusqu'au coucher de la nuit J -> J+1
 * (ou J+1 04:00 si le coucher est inconnu). Fin d'une activité : ended_at, sinon début + durée,
 * sinon début de l'activité suivante ou coucher (fin estimée). Les minutes sont coupées à la fenêtre.
 */
export function eveningOf(day: string, p: PeriodData): Evening {
  const start = startOfLocalDay(day).set({ hour: EVENING_START_HOUR });
  const bedIso = p.nights.get(addDays(day, 1))?.bedtime as string | null | undefined;
  const end = bedIso ? parseTimestamp(bedIso) : startOfLocalDay(addDays(day, 1)).set({ hour: EVENING_FALLBACK_END_HOUR });
  const candidates = [...(p.activities.get(day) ?? []), ...(p.activities.get(addDays(day, 1)) ?? [])].sort(
    (a, b) => parseTimestamp(a.started_at).toMillis() - parseTimestamp(b.started_at).toMillis(),
  );
  const segments: EveningSegment[] = [];
  candidates.forEach((a, i) => {
    const s = parseTimestamp(a.started_at);
    let e: DateTime | null = null;
    let estimated = false;
    if (a.ended_at) e = parseTimestamp(a.ended_at);
    else if (a.duration_min) e = s.plus({ minutes: a.duration_min });
    else {
      const next = candidates.slice(i + 1).find((b) => parseTimestamp(b.started_at) > s);
      const nextStart = next ? parseTimestamp(next.started_at) : null;
      if (nextStart && nextStart < end) e = nextStart;
      else if (bedIso) e = end;
      estimated = e !== null;
    }
    if (s >= end) return; // après le coucher
    if (e !== null && e <= start) return; // fini avant 20h
    if (e === null && s < start) return; // durée inconnue, commencé avant 20h
    const from = s > start ? s : start;
    const to = e === null ? null : e < end ? e : end;
    segments.push({
      activity: a,
      evening_min: to === null ? null : Math.max(0, Math.round(to.diff(from, 'minutes').minutes)),
      end_estimated: estimated,
      end: e === null ? null : e.toISO(),
    });
  });
  return { start: start.toISO()!, end: end.toISO()!, end_is_bedtime: Boolean(bedIso), segments };
}

function derive(day: string, p: PeriodData): Derived {
  const meals = p.meals.get(day) ?? [];
  const nightAfter = p.nights.get(addDays(day, 1));
  const nightBefore = p.nights.get(day);
  const candidates = [...meals, ...(p.meals.get(addDays(day, 1)) ?? [])];
  const lastMeal = lastMealBeforeBed(
    day,
    nightAfter?.bedtime as string | null | undefined,
    nightBefore?.wake_time as string | null | undefined,
    candidates,
  );
  return {
    last_meal_at: lastMeal,
    last_meal_to_bed_min: lastMeal && nightAfter?.bedtime ? minutesBetween(lastMeal, nightAfter.bedtime as string) : null,
    dinner_share_kcal: dinnerShare(meals),
  };
}

// ---------------------------------------------------------------------------
// Vue complète d'un jour
// ---------------------------------------------------------------------------

export async function getDay(dayInput: unknown) {
  const day = Day.parse(dayInput);
  const p = await loadPeriod(day, day);
  const meals = p.meals.get(day) ?? [];
  const nightAfter = p.nights.get(addDays(day, 1)) ?? null;
  return {
    day,
    moon: moonForNightAfter(day),
    meals,
    totals: sumNutrients(meals.map((m) => m.nutrients ?? {})),
    derived: derive(day, p),
    factors: p.factors.get(day) ?? null,
    workouts: p.workouts.get(day) ?? [],
    practices: splitPractices(day, p).day,
    activities: p.activities.get(day) ?? [],
    evening: eveningOf(day, p),
    night_after: nightAfter,
    practices_during_night_after: splitPractices(day, p).night,
    good_night:
      nightAfter && typeof nightAfter.readiness_score === 'number'
        ? nightAfter.readiness_score > GOOD_NIGHT_THRESHOLD
        : null,
    bipap_after: p.bipap.get(addDays(day, 1)) ?? null,
    night_before: p.nights.get(day) ?? null,
    alignment: `night_after et bipap_after = nuit du ${day} au ${addDays(day, 1)} (wake_date ${addDays(day, 1)})`,
  };
}

// ---------------------------------------------------------------------------
// Export journalier : une ligne par jour
// ---------------------------------------------------------------------------

export type ExportRow = Record<string, string | number | boolean | null>;

const NIGHT_EXPORT = [
  'bedtime', 'wake_time', 'sleep_duration_min', 'readiness_score', 'sleep_score', 'deep_min', 'rem_min',
  'light_min', 'awake_min', 'resting_hr', 'hrv_ms', 'hr_sleep_avg', 'spo2_avg', 'skin_temp_delta',
  'external_awakenings', 'respiratory_rate', 'time_in_bed_min', 'hrv_entropy', 'awake_count', 'full_awakenings',
  'sleep_score_estimated',
] as const;
const BIPAP_EXPORT = ['usage_min', 'ahi', 'leak_avg', 'leak_p95', 'pressure_avg'] as const;
const FACTOR_EXPORT = [
  'last_caffeine_at', 'caffeine_total_mg', 'nasal_congestion_evening', 'stress_evening', 'mood_evening',
  'screens_late', 'last_screen_at', 'bedroom_temp_c', 'daylight_min', 'steps',
] as const;

export const NutrientDetail = z.enum(['best', 'range']).describe('best = meilleure estimation seule ; range = min, max et best');

function nutrientColumns(detail: 'best' | 'range'): string[] {
  return NUTRIENT_KEYS.flatMap((k) => (detail === 'best' ? [`${k}_best`] : [`${k}_min`, `${k}_max`, `${k}_best`]));
}

export function exportColumns(detail: 'best' | 'range'): string[] {
  return [
    'day', 'weekday', 'moon_phase', 'moon_illumination',
    'meals_count', 'meals_with_photo_only', 'meals_from_recipe', 'snacks_count', 'snack_kcal_best',
    'deviations_count', 'deviation_kcal_best', ...DEVIATION_TYPES.map((t) => `deviations_${t}`),
    'first_meal_at', 'last_meal_at', 'last_meal_to_bed_min', 'dinner_share_kcal',
    ...nutrientColumns(detail),
    'workouts_count', 'workout_min_total', 'workout_min_high', 'last_workout_end_to_bed_min',
    'practices_count', 'practice_min_total', ...PRACTICE_TYPES.map((t) => `practices_${t}`), 'last_practice_end_to_bed_min',
    'evening_activities_count', 'evening_activities_unknown_duration', 'evening_screen_min', 'evening_high_stimulation_min',
    ...ACTIVITY_TYPES.map((t) => `evening_${t}_min`), 'last_screen_end_to_bed_min',
    ...FACTOR_EXPORT, 'walk_podcast', 'last_caffeine_to_bed_min', 'intakes', 'medications',
    'night_wake_date', ...NIGHT_EXPORT.map((k) => `night_${k}`), 'night_practices_count', 'good_night',
    ...BIPAP_EXPORT.map((k) => `bipap_${k}`),
  ];
}

const kcal = (list: Meal[]) => Math.round(list.reduce((s, m) => s + (m.nutrients?.energy_kcal?.best ?? 0), 0) * 100) / 100;

function buildRow(day: string, p: PeriodData, detail: 'best' | 'range'): ExportRow {
  const meals = p.meals.get(day) ?? [];
  const workouts = p.workouts.get(day) ?? [];
  const factors = p.factors.get(day);
  const wake = addDays(day, 1);
  const night = p.nights.get(wake);
  const bipap = p.bipap.get(wake);
  const moon = moonForNightAfter(day);
  const derived = derive(day, p);
  const { totals } = sumNutrients(meals.map((m) => m.nutrients ?? {}));
  const bedtime = (night?.bedtime as string | null | undefined) ?? null;

  const row: ExportRow = {
    day,
    weekday: startOfLocalDay(day).weekday, // 1 = lundi ... 7 = dimanche
    moon_phase: moon.moon_phase,
    moon_illumination: moon.moon_illumination,
    meals_count: meals.length,
    meals_with_photo_only: meals.filter((m) => m.input_detail === 'photo_only').length,
    meals_from_recipe: meals.filter((m) => m.recipe_id !== null && m.recipe_id !== undefined).length,
    snacks_count: meals.filter((m) => m.meal_type === 'snack').length,
    snack_kcal_best: kcal(meals.filter((m) => m.meal_type === 'snack')),
    deviations_count: meals.filter((m) => m.deviation === true).length,
    deviation_kcal_best: kcal(meals.filter((m) => m.deviation === true)),
    ...Object.fromEntries(DEVIATION_TYPES.map((t) => [`deviations_${t}`, meals.filter((m) => m.deviation_types?.includes(t)).length])),
    first_meal_at: meals[0]?.eaten_at ?? null,
    last_meal_at: derived.last_meal_at,
    last_meal_to_bed_min: derived.last_meal_to_bed_min,
    dinner_share_kcal: derived.dinner_share_kcal,
  };
  for (const k of NUTRIENT_KEYS) {
    const t = (totals as Nutrients)[k];
    if (detail === 'range') {
      row[`${k}_min`] = t?.min ?? null;
      row[`${k}_max`] = t?.max ?? null;
    }
    row[`${k}_best`] = t?.best ?? null;
  }
  let lastWorkoutEnd: string | null = null;
  for (const w of workouts) {
    const end = parseTimestamp(w.started_at).plus({ minutes: Number(w.duration_min) });
    const iso = end.toISO()!;
    if (!lastWorkoutEnd || end > parseTimestamp(lastWorkoutEnd)) lastWorkoutEnd = iso;
  }
  row.workouts_count = workouts.length;
  row.workout_min_total = workouts.reduce((s, w) => s + Number(w.duration_min), 0);
  row.workout_min_high = workouts.filter((w) => w.intensity === 'high').reduce((s, w) => s + Number(w.duration_min), 0);
  row.last_workout_end_to_bed_min = lastWorkoutEnd && bedtime ? minutesBetween(lastWorkoutEnd, bedtime) : null;
  const practices = splitPractices(day, p);
  row.practices_count = practices.day.length;
  row.practice_min_total = practices.day.reduce((s, x) => s + (x.duration_min ?? 0), 0);
  for (const t of PRACTICE_TYPES) row[`practices_${t}`] = practices.day.filter((x) => x.type === t).length;
  let lastPracticeEnd: string | null = null;
  for (const x of practices.day) {
    const end = parseTimestamp(x.done_at).plus({ minutes: x.duration_min ?? 0 });
    if (!lastPracticeEnd || end > parseTimestamp(lastPracticeEnd)) lastPracticeEnd = end.toISO()!;
  }
  row.last_practice_end_to_bed_min = lastPracticeEnd && bedtime ? minutesBetween(lastPracticeEnd, bedtime) : null;
  // Pratiques faites pendant la nuit (réveil nocturne) : conséquence d'une mauvaise nuit autant que cause,
  // d'où le préfixe night_ qui les exclut des variables explicatives des corrélations.
  row.night_practices_count = practices.night.length;
  // Soirée (20h -> coucher).
  const evening = eveningOf(day, p);
  const minOf = (pred: (s: EveningSegment) => boolean) =>
    evening.segments.filter(pred).reduce((sum, s) => sum + (s.evening_min ?? 0), 0);
  const isScreen = (s: EveningSegment) => (SCREEN_TYPES as readonly string[]).includes(s.activity.type);
  row.evening_activities_count = evening.segments.length;
  row.evening_activities_unknown_duration = evening.segments.filter((s) => s.evening_min === null).length;
  row.evening_screen_min = minOf(isScreen);
  row.evening_high_stimulation_min = minOf((s) => s.activity.stimulation === 'high');
  for (const t of ACTIVITY_TYPES) row[`evening_${t}_min`] = minOf((s) => s.activity.type === t);
  let lastScreenEnd: string | null = null;
  for (const s of evening.segments.filter(isScreen)) {
    if (s.end && (!lastScreenEnd || parseTimestamp(s.end) > parseTimestamp(lastScreenEnd))) lastScreenEnd = s.end;
  }
  row.last_screen_end_to_bed_min = lastScreenEnd && bedtime ? Math.max(0, minutesBetween(lastScreenEnd, bedtime)) : null;
  for (const k of FACTOR_EXPORT) row[k] = (factors?.[k] as ExportRow[string] | undefined) ?? null;
  row.last_caffeine_to_bed_min =
    factors?.last_caffeine_at && bedtime ? minutesBetween(factors.last_caffeine_at as string, bedtime) : null;
  // Podcast pendant la marche : non par défaut, y compris les jours sans facteurs saisis.
  row.walk_podcast = (factors?.walk_podcast as boolean | undefined) ?? false;
  const intakes = (factors?.intakes as { name: string; kind?: string }[] | undefined) ?? [];
  row.intakes = intakes.length ? intakes.map((i) => i.name).join(' | ') : null;
  const meds = intakes.filter((i) => i.kind === 'medication');
  row.medications = meds.length ? meds.map((i) => i.name).join(' | ') : null;
  row.night_wake_date = wake;
  for (const k of NIGHT_EXPORT) row[`night_${k}`] = (night?.[k] as ExportRow[string] | undefined) ?? null;
  row.good_night =
    typeof night?.readiness_score === 'number' ? night.readiness_score > GOOD_NIGHT_THRESHOLD : null;
  for (const k of BIPAP_EXPORT) row[`bipap_${k}`] = (bipap?.[k] as ExportRow[string] | undefined) ?? null;
  return row;
}

export const MAX_EXPORT_DAYS = 3660;

export const ExportQuery = z
  .strictObject({
    from: Day,
    to: Day,
    format: z.enum(['json', 'csv']).optional().describe('json (défaut) ou csv'),
    nutrients: NutrientDetail.optional().describe('Détail des nutriments : range (défaut pour l\'API) ou best'),
  })
  .refine((q) => q.from <= q.to, { message: 'from doit être <= to', path: ['to'] });

export async function buildDailyRows(from: string, to: string, detail: 'best' | 'range' = 'range'): Promise<ExportRow[]> {
  if (daysBetween(from, to) + 1 > MAX_EXPORT_DAYS) {
    throw new AppError(422, 'Période trop longue', `Maximum ${MAX_EXPORT_DAYS} jours par export.`, [
      { field: 'to', message: 'Période trop longue' },
    ]);
  }
  const p = await loadPeriod(from, to);
  return dayRange(from, to).map((d) => buildRow(d, p, detail));
}

export function rowsToCsv(rows: ExportRow[], detail: 'best' | 'range'): string {
  return stringify(rows, {
    header: true,
    columns: exportColumns(detail),
    cast: { boolean: (v) => (v ? '1' : '0') },
  });
}

// ---------------------------------------------------------------------------
// Statistiques : résumé et données manquantes
// ---------------------------------------------------------------------------

const KEY_FACTORS = ['caffeine_total_mg', 'last_caffeine_at', 'stress_evening', 'mood_evening', 'nasal_congestion_evening', 'screens_late'] as const;

export interface MissingDay {
  day: string;
  missing: string[];
}

function missingFor(day: string, p: PeriodData): string[] {
  const out: string[] = [];
  const meals = p.meals.get(day) ?? [];
  if (meals.length === 0) out.push('meals');
  else {
    if (!meals.some((m) => m.meal_type === 'dinner')) out.push('meals.dinner');
    if (!meals.some((m) => m.nutrients?.energy_kcal)) out.push('meals.energy_kcal');
  }
  const f = p.factors.get(day);
  if (!f) out.push('factors');
  else for (const k of KEY_FACTORS) if (f[k] === null || f[k] === undefined) out.push(`factors.${k}`);
  const wake = addDays(day, 1);
  const n = p.nights.get(wake);
  if (!n) out.push(`night(wake_date=${wake})`);
  else {
    if (n.readiness_score === null || n.readiness_score === undefined) out.push(`night.readiness_score(wake_date=${wake})`);
    if (n.sleep_score === null || n.sleep_score === undefined) out.push(`night.sleep_score(wake_date=${wake})`);
    if ([n.light_min, n.deep_min, n.rem_min].some((v) => v === null || v === undefined)) {
      out.push(`night.sleep_stages(wake_date=${wake})`);
    }
    if (!n.bedtime) out.push(`night.bedtime(wake_date=${wake})`);
    if (!n.wake_time) out.push(`night.wake_time(wake_date=${wake})`);
  }
  if (!p.bipap.get(wake)) out.push(`bipap(wake_date=${wake})`);
  return out;
}

export const RangeOnly = z
  .strictObject({ from: Day, to: Day })
  .refine((q) => q.from <= q.to, { message: 'from doit être <= to', path: ['to'] })
  .refine((q) => daysBetween(q.from, q.to) < MAX_EXPORT_DAYS, { message: `Maximum ${MAX_EXPORT_DAYS} jours`, path: ['to'] });

export async function getMissingData(
  input: unknown,
): Promise<{ from: string; to: string; days: MissingDay[]; complete_days: number; warnings?: string[] }> {
  const { from, to } = RangeOnly.parse(input);
  const p = await loadPeriod(from, to);
  const days: MissingDay[] = [];
  let complete = 0;
  for (const d of dayRange(from, to)) {
    const missing = missingFor(d, p);
    if (missing.length) days.push({ day: d, missing });
    else complete++;
  }
  const warnings: string[] = [];
  const google = await getGoogleStatus();
  if (google.configured && google.status !== 'ok') {
    warnings.push(`Import Google Health en panne (${google.status}${google.last_error ? ` : ${google.last_error}` : ''}). ${google.action ?? ''}`.trim());
  }
  return { from, to, days, complete_days: complete, ...(warnings.length ? { warnings } : {}) };
}

/** Un jour est "complet" s'il a des repas avec énergie, des facteurs et une nuit suivante avec score d'aptitude. */
function isComplete(day: string, p: PeriodData): boolean {
  const meals = p.meals.get(day) ?? [];
  const n = p.nights.get(addDays(day, 1));
  return (
    meals.some((m) => m.nutrients?.energy_kcal) &&
    p.factors.has(day) &&
    typeof n?.readiness_score === 'number'
  );
}

export async function getSummary(input: unknown) {
  const { from, to } = RangeOnly.parse(input);
  const p = await loadPeriod(from, to);
  const days = dayRange(from, to);
  let complete = 0;
  let good = 0;
  let bad = 0;
  let noScore = 0;
  const missingCounts: Record<string, number> = {};
  for (const d of days) {
    if (isComplete(d, p)) complete++;
    const n = p.nights.get(addDays(d, 1));
    if (typeof n?.readiness_score === 'number') {
      if (n.readiness_score > GOOD_NIGHT_THRESHOLD) good++;
      else bad++;
    } else noScore++;
    for (const m of missingFor(d, p)) {
      const key = m.replace(/\(wake_date=.*\)$/, '');
      missingCounts[key] = (missingCounts[key] ?? 0) + 1;
    }
  }
  return {
    from,
    to,
    days: days.length,
    complete_days: complete,
    good_nights: good,
    bad_nights: bad,
    nights_without_readiness: noScore,
    good_night_rule: `readiness_score > ${GOOD_NIGHT_THRESHOLD}`,
    missing_field_counts: Object.fromEntries(Object.entries(missingCounts).sort((a, b) => b[1] - a[1])),
  };
}
