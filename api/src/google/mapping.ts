/**
 * Conversion des données Google Health (API v4) en champs de nuit (table nights).
 * Fonctions pures, testées sur des données au format réel.
 *
 * Pièges déjà résolus dans Personal-GoogleHealth et repris ici :
 * - seule la nuit principale compte (metadata.mainSleep ; une sieste porte metadata.nap) ;
 * - le résumé des stades existe sous deux formes (stagesSummary / type, stageSummaries / stage),
 *   avec des nombres en chaînes, et peut répéter chaque stade : on prend le maximum, jamais la somme ;
 * - awake_count = le "count" AWAKE du résumé (éveils brefs compris) ; full_awakenings = nombre de
 *   périodes AWAKE de 5 minutes ou plus dans "stages" ;
 * - endormi = léger + profond + paradoxal, jamais summary.minutesAsleep ;
 * - les types quotidiens se rattachent à la date de leur charge utile ("date"), qui est la date du réveil.
 *
 * Jamais d'écriture de readiness_score ni de sleep_score : l'API ne les fournit pas, ce sont des
 * valeurs relevées dans l'application. Une valeur absente n'est jamais envoyée (null effacerait une
 * saisie manuelle).
 */
import { DateTime } from 'luxon';
import { localDay } from '../time.js';

type Json = Record<string, unknown>;

export interface GoogleNightPatch {
  bedtime?: string;
  wake_time?: string;
  sleep_duration_min?: number;
  time_in_bed_min?: number;
  light_min?: number;
  deep_min?: number;
  rem_min?: number;
  awake_min?: number;
  awake_count?: number;
  full_awakenings?: number;
  hrv_ms?: number;
  hrv_entropy?: number;
  resting_hr?: number;
  spo2_avg?: number;
  respiratory_rate?: number;
  skin_temp_delta?: number;
}

/** Types demandés à l'API, et la clé de l'objet qui porte la mesure dans chaque point. */
export const GOOGLE_TYPES = {
  sleep: 'sleep',
  'daily-heart-rate-variability': 'dailyHeartRateVariability',
  'daily-resting-heart-rate': 'dailyRestingHeartRate',
  'daily-oxygen-saturation': 'dailyOxygenSaturation',
  'daily-respiratory-rate': 'dailyRespiratoryRate',
  'daily-sleep-temperature-derivations': 'dailySleepTemperatureDerivations',
} as const;
export type GoogleType = keyof typeof GOOGLE_TYPES;

export type GooglePoints = Partial<Record<GoogleType, Json[]>>;

const FULL_AWAKENING_MIN = 5;

const isObj = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v);

function num(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return undefined;
}

const round = (v: number, digits: number) => Math.round(v * 10 ** digits) / 10 ** digits;

function inRange(v: number | undefined, min: number, max: number): number | undefined {
  return v !== undefined && v >= min && v <= max ? v : undefined;
}

function civilDate(d: unknown): string | undefined {
  if (!isObj(d)) return undefined;
  const y = num(d.year);
  const m = num(d.month);
  const day = num(d.day);
  if (!y || !m || !day) return undefined;
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function instant(v: unknown): DateTime | undefined {
  if (typeof v !== 'string') return undefined;
  const dt = DateTime.fromISO(v, { setZone: true });
  return dt.isValid ? dt : undefined;
}

// ---------------------------------------------------------------------------
// Calories dépensées
// ---------------------------------------------------------------------------

/**
 * Points dailyRollUp de total-calories -> kcal par date locale. Format relevé sur des données réelles :
 * {"civilStartTime":{"date":{...}},"totalCalories":{"kcalSum":2460.779787}}. Un jour sans montre n'a pas de valeur.
 */
export function toDailyCalories(points: Json[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const p of points) {
    const day = isObj(p.civilStartTime) ? civilDate(p.civilStartTime.date) : undefined;
    const kcal = isObj(p.totalCalories) ? inRange(num(p.totalCalories.kcalSum), 1, 20000) : undefined;
    if (day && kcal !== undefined) out.set(day, round(kcal, 1));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Sommeil
// ---------------------------------------------------------------------------

/** Vrai si la session est la nuit principale, faux si c'est une sieste, undefined si rien ne le dit. */
function isMainSleep(s: Json): boolean | undefined {
  const meta = isObj(s.metadata) ? s.metadata : {};
  if (typeof meta.mainSleep === 'boolean') return meta.mainSleep;
  if (typeof meta.nap === 'boolean') return !meta.nap;
  if (s.type === 'MAIN_SLEEP') return true;
  if (s.type === 'NAP' || s.type === 'SLEEP_TYPE_NAP') return false;
  return undefined;
}

interface StageFold {
  minutes: Partial<Record<'light' | 'deep' | 'rem' | 'awake', number>>;
  counts: Partial<Record<'light' | 'deep' | 'rem' | 'awake', number>>;
}

const STAGES: Record<string, 'light' | 'deep' | 'rem' | 'awake'> = { LIGHT: 'light', DEEP: 'deep', REM: 'rem', AWAKE: 'awake' };

function stageName(entry: Json): 'light' | 'deep' | 'rem' | 'awake' | undefined {
  const name = typeof entry.type === 'string' ? entry.type : typeof entry.stage === 'string' ? entry.stage : undefined;
  return name ? STAGES[name] : undefined;
}

export function foldStages(summary: unknown): StageFold | undefined {
  if (!isObj(summary)) return undefined;
  const entries = Array.isArray(summary.stagesSummary) ? summary.stagesSummary : Array.isArray(summary.stageSummaries) ? summary.stageSummaries : undefined;
  if (!entries) return undefined;
  const fold: StageFold = { minutes: {}, counts: {} };
  for (const e of entries) {
    if (!isObj(e)) continue;
    const stage = stageName(e);
    if (!stage) continue;
    const m = num(e.minutes);
    if (m !== undefined && m > (fold.minutes[stage] ?? -1)) fold.minutes[stage] = m;
    const c = num(e.count);
    if (c !== undefined && c > (fold.counts[stage] ?? -1)) fold.counts[stage] = c;
  }
  return Object.keys(fold.minutes).length ? fold : undefined;
}

/** Périodes AWAKE de 5 minutes ou plus ; undefined si la nuit n'a pas de stades détaillés. */
export function countFullAwakenings(stages: unknown): number | undefined {
  if (!Array.isArray(stages) || stages.length === 0) return undefined;
  let n = 0;
  for (const e of stages) {
    if (!isObj(e) || stageName(e) !== 'awake') continue;
    const bounds = isObj(e.interval) ? e.interval : e;
    const start = instant(bounds.startTime);
    const end = instant(bounds.endTime);
    if (!start || !end) continue;
    if (end.diff(start, 'minutes').minutes >= FULL_AWAKENING_MIN) n++;
  }
  return n;
}

function sleepPatch(s: Json): { wake: string; minutes: number; patch: GoogleNightPatch } | undefined {
  const interval = isObj(s.interval) ? s.interval : undefined;
  const start = instant(interval?.startTime);
  const end = instant(interval?.endTime);
  if (!start || !end || end <= start) return undefined;
  const patch: GoogleNightPatch = {
    bedtime: start.toUTC().toISO({ suppressMilliseconds: true })!,
    wake_time: end.toUTC().toISO({ suppressMilliseconds: true })!,
    time_in_bed_min: Math.round(end.diff(start, 'minutes').minutes),
  };
  const fold = foldStages(s.summary);
  const { light, deep, rem, awake } = fold?.minutes ?? {};
  // Stades détaillés seulement (nuits "STAGES") : une nuit "CLASSIC" n'a ni léger ni profond ni paradoxal.
  if (fold && light !== undefined && deep !== undefined && rem !== undefined) {
    patch.light_min = light;
    patch.deep_min = deep;
    patch.rem_min = rem;
    patch.sleep_duration_min = light + deep + rem;
    if (awake !== undefined) patch.awake_min = awake;
    patch.awake_count = fold.counts.awake ?? 0;
    const full = countFullAwakenings(s.stages);
    if (full !== undefined) patch.full_awakenings = full;
  }
  return { wake: localDay(end.toJSDate()), minutes: patch.time_in_bed_min!, patch };
}

// ---------------------------------------------------------------------------
// Types quotidiens
// ---------------------------------------------------------------------------

function dailyPatch(type: Exclude<GoogleType, 'sleep'>, o: Json): GoogleNightPatch {
  switch (type) {
    case 'daily-heart-rate-variability': {
      const hrv = inRange(num(o.averageHeartRateVariabilityMilliseconds), 0, 500);
      const entropy = inRange(num(o.entropy), 0, 10);
      return { ...(hrv !== undefined && { hrv_ms: round(hrv, 1) }), ...(entropy !== undefined && { hrv_entropy: round(entropy, 3) }) };
    }
    case 'daily-resting-heart-rate': {
      // Le format réel porte beatsPerMinute (en chaîne) ; restingHeartRate est l'ancienne forme.
      const bpm = inRange(num(o.beatsPerMinute) ?? num(o.restingHeartRate), 1, 250);
      return bpm !== undefined ? { resting_hr: round(bpm, 1) } : {};
    }
    case 'daily-oxygen-saturation': {
      const spo2 = inRange(num(o.averagePercentage), 50, 100);
      return spo2 !== undefined ? { spo2_avg: round(spo2, 1) } : {};
    }
    case 'daily-respiratory-rate': {
      const br = inRange(num(o.breathsPerMinute), 0.1, 60);
      return br !== undefined ? { respiratory_rate: round(br, 1) } : {};
    }
    case 'daily-sleep-temperature-derivations': {
      const nightly = num(o.nightlyTemperatureCelsius);
      const baseline = num(o.baselineTemperatureCelsius);
      if (nightly === undefined || baseline === undefined) return {};
      const delta = inRange(round(nightly - baseline, 2), -10, 10);
      return delta !== undefined ? { skin_temp_delta: delta } : {};
    }
  }
}

function updatedAt(p: Json): string {
  return typeof p.updateTime === 'string' ? p.updateTime : '';
}

/**
 * Regroupe les points de tous les types par date de réveil.
 * Plusieurs points pour une même date : le plus récemment mis à jour l'emporte (nuit : la plus longue).
 */
export function toNightPatches(points: GooglePoints): Map<string, GoogleNightPatch> {
  const out = new Map<string, GoogleNightPatch>();
  const merge = (wake: string, patch: GoogleNightPatch) => {
    if (Object.keys(patch).length === 0) return;
    out.set(wake, { ...out.get(wake), ...patch });
  };

  const best = new Map<string, { minutes: number; patch: GoogleNightPatch }>();
  for (const p of points.sleep ?? []) {
    const s = isObj(p.sleep) ? p.sleep : undefined;
    if (!s || isMainSleep(s) === false) continue;
    const night = sleepPatch(s);
    if (!night) continue;
    const prev = best.get(night.wake);
    if (!prev || night.minutes > prev.minutes) best.set(night.wake, night);
  }
  for (const [wake, n] of best) merge(wake, n.patch);

  for (const type of Object.keys(GOOGLE_TYPES) as GoogleType[]) {
    if (type === 'sleep') continue;
    const key = GOOGLE_TYPES[type];
    const sorted = [...(points[type] ?? [])].sort((a, b) => updatedAt(a).localeCompare(updatedAt(b)));
    for (const p of sorted) {
      const o = isObj(p[key]) ? (p[key] as Json) : undefined;
      const day = civilDate(o?.date);
      if (!o || !day) continue;
      merge(day, dailyPatch(type, o));
    }
  }
  return out;
}

/** Filtre AIP-160 d'une fenêtre de dates de réveil [from, to] (les champs civils n'acceptent que >= et <). */
export function buildFilter(type: GoogleType, from: string, toExclusive: string): string {
  const field = type.replace(/-/g, '_');
  if (type === 'sleep') {
    return `sleep.interval.civil_end_time >= "${from}" AND sleep.interval.civil_end_time < "${toExclusive}"`;
  }
  return `${field}.date >= "${from}" AND ${field}.date < "${toExclusive}"`;
}
