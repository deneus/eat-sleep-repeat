import { NUTRIENT_KEYS, type NutrientKey, type NutrientRange, type Nutrients } from './schemas.js';

const round = (x: number, digits = 2) => {
  const f = 10 ** digits;
  return Math.round(x * f) / f;
};

/** Multiplie chaque fourchette par un facteur (portions mangées). */
export function scaleNutrients(n: Nutrients, factor: number): Nutrients {
  const out: Nutrients = {};
  for (const [k, r] of Object.entries(n) as [NutrientKey, NutrientRange][]) {
    out[k] = { min: round(r.min * factor), max: round(r.max * factor), best: round(r.best * factor) };
  }
  return out;
}

export interface NutrientTotals {
  /** Pour chaque nutriment : somme des min, des max et des best. */
  totals: Nutrients;
  /** Nombre de repas où chaque nutriment est renseigné (un total sur 1 repas sur 3 n'est pas un total complet). */
  coverage: Partial<Record<NutrientKey, number>>;
  meal_count: number;
}

export function sumNutrients(list: Nutrients[]): NutrientTotals {
  const totals: Nutrients = {};
  const coverage: Partial<Record<NutrientKey, number>> = {};
  for (const n of list) {
    for (const k of NUTRIENT_KEYS) {
      const r = n[k];
      if (!r) continue;
      const t = totals[k] ?? { min: 0, max: 0, best: 0 };
      totals[k] = { min: round(t.min + r.min), max: round(t.max + r.max), best: round(t.best + r.best) };
      coverage[k] = (coverage[k] ?? 0) + 1;
    }
  }
  return { totals, coverage, meal_count: list.length };
}
