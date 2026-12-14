/**
 * Corrélations de Spearman entre chaque variable journalière (jour J) et une cible
 * mesurée sur la nuit J -> J+1 (par défaut le score d'aptitude).
 */
import { z } from 'zod';
import { Day } from '../schemas.js';
import { daysBetween } from '../time.js';
import { MAX_EXPORT_DAYS, buildDailyRows, type ExportRow } from './analysis.js';

export const MIN_N = 20;

/** Rangs moyens (ex aequo = moyenne des rangs). */
export function ranks(values: number[]): number[] {
  const idx = values.map((v, i) => [v, i] as const).sort((a, b) => a[0] - b[0]);
  const r = new Array<number>(values.length);
  let i = 0;
  while (i < idx.length) {
    let j = i;
    while (j + 1 < idx.length && idx[j + 1]![0] === idx[i]![0]) j++;
    const avg = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) r[idx[k]![1]] = avg;
    i = j + 1;
  }
  return r;
}

function pearson(x: number[], y: number[]): number | null {
  const n = x.length;
  const mx = x.reduce((a, b) => a + b, 0) / n;
  const my = y.reduce((a, b) => a + b, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = x[i]! - mx;
    const dy = y[i]! - my;
    sxy += dx * dy;
    sxx += dx * dx;
    syy += dy * dy;
  }
  if (sxx === 0 || syy === 0) return null; // variable constante
  return sxy / Math.sqrt(sxx * syy);
}

export function spearman(x: number[], y: number[]): number | null {
  if (x.length !== y.length || x.length < 3) return null;
  return pearson(ranks(x), ranks(y));
}

/**
 * Intervalle de confiance à 95 % par transformation de Fisher, avec l'erreur type
 * de Fieller, Hartley et Pearson (1957) pour Spearman : sqrt(1.06 / (n - 3)).
 */
export function spearmanCI(rho: number, n: number): [number, number] | null {
  if (n <= 3) return null;
  const r = Math.max(-0.999999, Math.min(0.999999, rho));
  const z = Math.atanh(r);
  const se = Math.sqrt(1.06 / (n - 3));
  const round = (v: number) => Math.round(v * 1000) / 1000;
  return [round(Math.tanh(z - 1.96 * se)), round(Math.tanh(z + 1.96 * se))];
}

const round3 = (v: number) => Math.round(v * 1000) / 1000;

/** Colonnes non explicatives : identifiants, horodatages bruts, et mesures de la même nuit que la cible. */
function isCandidate(col: string, target: string): boolean {
  if (col === target || col === 'day' || col === 'night_wake_date' || col === 'intakes' || col === 'good_night') return false;
  // Variables circulaires ou catégorielles : un rang n'a pas de sens (la lune passe par moon_illumination).
  if (col === 'weekday' || col === 'moon_phase') return false;
  if (col.startsWith('night_')) return false; // issues de la même nuit : ce sont des résultats, pas des causes
  if (col.endsWith('_at') || col === 'last_meal_at' || col === 'first_meal_at') return false;
  return true;
}

function toNumber(v: ExportRow[string] | undefined): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  return null;
}

export const TARGETS = [
  'readiness_score', 'sleep_score', 'sleep_score_estimated', 'hrv_ms', 'resting_hr', 'sleep_duration_min', 'deep_min',
  'rem_min', 'awake_min', 'spo2_avg', 'hr_sleep_avg', 'skin_temp_delta', 'respiratory_rate', 'hrv_entropy',
  'awake_count', 'full_awakenings',
] as const;

export const CorrelationQuery = z
  .strictObject({
    target: z.enum(TARGETS).optional().describe('Variable de la nuit J -> J+1 à expliquer (défaut readiness_score)'),
    from: Day,
    to: Day,
    min_n: z.coerce.number().int().min(MIN_N).max(10000).optional().describe(`Seuil de n (minimum et défaut ${MIN_N})`),
    top: z.coerce.number().int().min(1).max(200).optional().describe('Nombre de variables renvoyées (défaut 30, triées par |rho|)'),
  })
  .refine((q) => q.from <= q.to, { message: 'from doit être <= to', path: ['to'] })
  .refine((q) => daysBetween(q.from, q.to) < MAX_EXPORT_DAYS, { message: `Maximum ${MAX_EXPORT_DAYS} jours`, path: ['to'] });

export interface CorrelationEntry {
  variable: string;
  n: number;
  rho: number | null;
  ci95: [number, number] | null;
  /** true si n >= seuil et l'intervalle de confiance exclut 0. */
  ci_excludes_zero: boolean | null;
  status: 'ok' | 'insufficient_n' | 'constant';
}

export async function getCorrelations(input: unknown) {
  const q = CorrelationQuery.parse(input);
  const target = q.target ?? 'readiness_score';
  const minN = q.min_n ?? MIN_N;
  const top = q.top ?? 30;
  const rows = await buildDailyRows(q.from, q.to, 'best');
  const targetCol = `night_${target}`;
  const columns = Object.keys(rows[0] ?? {}).filter((c) => isCandidate(c, targetCol));

  const results: CorrelationEntry[] = [];
  for (const col of columns) {
    const xs: number[] = [];
    const ys: number[] = [];
    for (const r of rows) {
      const x = toNumber(r[col]);
      const y = toNumber(r[targetCol]);
      if (x !== null && y !== null) {
        xs.push(x);
        ys.push(y);
      }
    }
    const n = xs.length;
    if (n === 0) continue;
    const rho = spearman(xs, ys);
    if (rho === null) {
      results.push({ variable: col, n, rho: null, ci95: null, ci_excludes_zero: null, status: n < 3 ? 'insufficient_n' : 'constant' });
      continue;
    }
    if (n < minN) {
      // Pas de conclusion sous le seuil : on ne publie ni rho ni intervalle.
      results.push({ variable: col, n, rho: null, ci95: null, ci_excludes_zero: null, status: 'insufficient_n' });
      continue;
    }
    const ci = spearmanCI(rho, n);
    results.push({
      variable: col,
      n,
      rho: round3(rho),
      ci95: ci,
      ci_excludes_zero: ci ? ci[0] > 0 || ci[1] < 0 : null,
      status: 'ok',
    });
  }
  const ok = results.filter((r) => r.status === 'ok').sort((a, b) => Math.abs(b.rho!) - Math.abs(a.rho!));
  const insufficient = results.filter((r) => r.status === 'insufficient_n');
  const targetN = rows.filter((r) => toNumber(r[targetCol]) !== null).length;
  const conclusive = ok.length > 0;
  return {
    target: targetCol,
    from: q.from,
    to: q.to,
    alignment: 'variables du jour J contre la nuit J -> J+1 (wake_date = J+1)',
    method: 'Spearman, paires complètes ; IC 95 % par transformation de Fisher, erreur type sqrt(1.06/(n-3))',
    min_n: minN,
    target_n: targetN,
    conclusive,
    verdict: conclusive
      ? `Corrélations calculées pour ${ok.length} variable(s). Ce sont des associations, pas des causes ; avec ${ok.length} tests, certaines paraîtront significatives par hasard (environ 1 sur 20).`
      : `Pas de conclusion : aucune variable n'a au moins ${minN} jours de données appariées avec la cible (cible renseignée sur ${targetN} jour(s)).`,
    correlations: ok.slice(0, top),
    insufficient_n: insufficient.map((r) => ({ variable: r.variable, n: r.n })),
  };
}
