/**
 * Bilan nutritionnel d'un jour : quantités mangées, cibles journalières, pourcentages,
 * manques réels et nutriments jamais estimés.
 *
 * Règle centrale : un nutriment absent des repas n'est pas un manque, c'est une donnée inconnue.
 *  - renseigné dans tous les repas      -> pourcentage utilisable, peut figurer dans gaps ;
 *  - renseigné dans une partie des repas -> partial=true : le total est un minimum, jamais un manque ;
 *  - renseigné nulle part                -> not_estimated, sans pourcentage (surtout pas 0 %).
 */
import { z } from 'zod';
import { audit, type Ctx } from '../audit.js';
import { query, tx } from '../db.js';
import { sumNutrients } from '../nutrients.js';
import { Day, NUTRIENT_GROUPS, type NutrientKey } from '../schemas.js';
import { addDays, localDay, today } from '../time.js';
import { mealsForDays } from './meals.js';
import { clean, partialUpsert, type Row } from './sql.js';

// ---------------------------------------------------------------------------
// Profil
// ---------------------------------------------------------------------------

export const ProfileFields = z.strictObject({
  weight_kg: z.number().min(30).max(300).nullable().optional().describe('Poids en kg (cible protéines = 1 g par kg)'),
  height_cm: z.number().min(100).max(250).nullable().optional(),
  birth_year: z.number().int().min(1900).max(2100).nullable().optional(),
  sex: z.enum(['male', 'female']).nullable().optional().describe('Sert aux valeurs de référence ; à demander, ne jamais déduire'),
  energy_target_kcal: z.number().int().min(800).max(6000).nullable().optional().describe("Cible d'énergie choisie par Denis ; sinon estimée"),
});
export type ProfileFields = z.infer<typeof ProfileFields>;

export interface Profile {
  weight_kg: number | null;
  height_cm: number | null;
  birth_year: number | null;
  sex: 'male' | 'female' | null;
  energy_target_kcal: number | null;
}

const EMPTY: Profile = { weight_kg: null, height_cm: null, birth_year: null, sex: null, energy_target_kcal: null };

export async function getProfile(): Promise<Profile> {
  const [row] = await query<Profile & Row>(
    'SELECT weight_kg, height_cm, birth_year, sex, energy_target_kcal FROM profile WHERE id = 1 AND deleted_at IS NULL',
  );
  return row ?? EMPTY;
}

export async function setProfile(ctx: Ctx, input: unknown): Promise<Row> {
  const p = ProfileFields.parse(input);
  return tx(async (c) => {
    const row = await partialUpsert(c, 'profile', 'id', 1, { ...p });
    await audit(c, ctx, 'profile', 1, p);
    const { id: _id, created_at: _c, ...rest } = clean(row as Row);
    return rest;
  });
}

// ---------------------------------------------------------------------------
// Énergie et cibles
// ---------------------------------------------------------------------------

/** Niveau d'activité physique "modérément actif" (EFSA). */
const PAL = 1.6;
const KCAL_TO_MJ = 0.004184;

export interface BurnedDay {
  day: string;
  burned_kcal: number;
  fetched_at: string;
}

/** Nombre de jours précédents moyennés, et minimum pour que la moyenne ait un sens. */
const BURN_WINDOW_DAYS = 14;
const BURN_MIN_DAYS = 5;

/**
 * Cible d'énergie (équilibre : manger ce qui est dépensé), par ordre de priorité :
 *  - chosen       : fixée par Denis ;
 *  - measured     : calories dépensées ce jour-là selon la montre, une fois la journée finie ;
 *  - measured_avg : moyenne des 14 derniers jours mesurés (journée en cours ou sans montre) ;
 *  - estimated    : Mifflin-St Jeor x PAL.
 * Un total sous le métabolisme de base est impossible sur un jour entier : jour incomplet, ignoré.
 */
export function energyTarget(
  p: Profile,
  day: string,
  burned: BurnedDay[] = [],
): { kcal: number | null; basis: 'chosen' | 'measured' | 'measured_avg' | 'estimated' | null } {
  const tens = (x: number) => Math.round(x / 10) * 10;
  if (p.energy_target_kcal) return { kcal: p.energy_target_kcal, basis: 'chosen' };
  const age = p.birth_year === null ? null : Number(day.slice(0, 4)) - p.birth_year;
  const bmr =
    p.weight_kg && p.height_cm && age !== null && p.sex
      ? 10 * p.weight_kg + 6.25 * p.height_cm - 5 * age + (p.sex === 'male' ? 5 : -161)
      : null;
  // Valeur lue pendant la journée elle-même : partielle.
  const full = burned.filter((b) => localDay(b.fetched_at) > b.day && b.burned_kcal >= (bmr ?? 1200));
  const own = full.find((b) => b.day === day);
  if (own) return { kcal: tens(own.burned_kcal), basis: 'measured' };
  const before = full.filter((b) => b.day < day && b.day >= addDays(day, -BURN_WINDOW_DAYS));
  if (before.length >= BURN_MIN_DAYS) {
    return { kcal: tens(before.reduce((s, b) => s + b.burned_kcal, 0) / before.length), basis: 'measured_avg' };
  }
  return bmr === null ? { kcal: null, basis: null } : { kcal: tens(bmr * PAL), basis: 'estimated' };
}

interface Basis {
  weight: number | null;
  kcal: number | null;
  sex: 'male' | 'female' | null;
  age: number | null;
}

type Kind = 'target' | 'limit' | 'info';
interface Reference {
  label: string;
  kind: Kind;
  /** null = le profil ne permet pas de calculer la cible. Absent pour kind = info. */
  value?: (b: Basis) => number | null;
}

const fixed = (v: number) => () => v;
const bySex = (male: number, female: number) => (b: Basis) => (b.sex === null ? null : b.sex === 'male' ? male : female);
/** Part de l'énergie convertie en grammes. */
const energyShare = (share: number, kcalPerG: number) => (b: Basis) => (b.kcal === null ? null : (b.kcal * share) / kcalPerG);
const perMj = (v: number) => (b: Basis) => (b.kcal === null ? null : b.kcal * KCAL_TO_MJ * v);

/**
 * Valeurs de référence pour adultes : EFSA, Dietary Reference Values for nutrients, summary report (2017),
 * tableaux 2, 5, 7, 9 et 11 (PRI, ou AI à défaut). Exceptions signalées ligne par ligne.
 * Repères de population, pas un avis médical.
 */
export const REFERENCES: Record<NutrientKey, Reference> = {
  energy_kcal: { label: 'Énergie', kind: 'target', value: (b) => b.kcal },
  // Choix de Denis : 1 g par kg de poids (l'EFSA recommande 0,83 g/kg).
  protein_g: { label: 'Protéines', kind: 'target', value: (b) => b.weight },
  // Milieu des fourchettes EFSA : glucides 45-60 % et lipides 20-35 % de l'énergie.
  carbs_g: { label: 'Glucides', kind: 'target', value: energyShare(0.525, 4) },
  fat_g: { label: 'Lipides', kind: 'target', value: energyShare(0.275, 9) },
  fiber_g: { label: 'Fibres', kind: 'target', value: fixed(25) },
  // Acide alpha-linolénique 0,5 % de l'énergie + EPA et DHA 250 mg.
  omega3_g: { label: 'Oméga-3', kind: 'target', value: (b) => (b.kcal === null ? null : (b.kcal * 0.005) / 9 + 0.25) },
  omega6_g: { label: 'Oméga-6', kind: 'target', value: energyShare(0.04, 9) },
  // OMS : moins de 10 % de l'énergie.
  saturated_fat_g: { label: 'Graisses saturées', kind: 'limit', value: energyShare(0.1, 9) },
  // Sucres totaux : la limite OMS ne porte que sur les sucres libres, donc pas de pourcentage.
  sugars_g: { label: 'Sucres totaux', kind: 'info' },
  // OMS : moins de 2000 mg par jour.
  sodium_mg: { label: 'Sodium', kind: 'limit', value: fixed(2000) },
  // Avis EFSA de 2015 sur la caféine : jusqu'à 400 mg par jour chez l'adulte (valeur connue, page non relue).
  caffeine_mg: { label: 'Caféine', kind: 'limit', value: fixed(400) },
  alcohol_g: { label: 'Alcool', kind: 'info' },
  glycemic_load: { label: 'Charge glycémique', kind: 'info' },
  tryptophan_mg: { label: 'Tryptophane', kind: 'info' },
  magnesium_mg: { label: 'Magnésium', kind: 'target', value: bySex(350, 300) },
  calcium_mg: { label: 'Calcium', kind: 'target', value: (b) => (b.age !== null && b.age < 25 ? 1000 : 950) },
  potassium_mg: { label: 'Potassium', kind: 'target', value: fixed(3500) },
  // Femmes : valeur avant la ménopause (11 mg après).
  iron_mg: { label: 'Fer', kind: 'target', value: bySex(11, 16) },
  // Dépend des phytates ; 900 mg/jour retenu (beaucoup de légumineuses et de céréales complètes).
  zinc_mg: { label: 'Zinc', kind: 'target', value: bySex(14, 11) },
  selenium_ug: { label: 'Sélénium', kind: 'target', value: fixed(70) },
  iodine_ug: { label: 'Iode', kind: 'target', value: fixed(150) },
  vit_a_ug: { label: 'Vitamine A', kind: 'target', value: bySex(750, 650) },
  vit_b1_mg: { label: 'Vitamine B1', kind: 'target', value: perMj(0.1) },
  vit_b2_mg: { label: 'Vitamine B2', kind: 'target', value: fixed(1.6) },
  vit_b3_mg: { label: 'Vitamine B3', kind: 'target', value: perMj(1.6) },
  vit_b6_mg: { label: 'Vitamine B6', kind: 'target', value: bySex(1.7, 1.6) },
  vit_b9_ug: { label: 'Vitamine B9', kind: 'target', value: fixed(330) },
  vit_b12_ug: { label: 'Vitamine B12', kind: 'target', value: fixed(4) },
  vit_c_mg: { label: 'Vitamine C', kind: 'target', value: bySex(110, 95) },
  vit_d_ug: { label: 'Vitamine D', kind: 'target', value: fixed(15) },
  vit_e_mg: { label: 'Vitamine E', kind: 'target', value: bySex(13, 11) },
  vit_k_ug: { label: 'Vitamine K', kind: 'target', value: fixed(70) },
};

// ---------------------------------------------------------------------------
// Bilan du jour
// ---------------------------------------------------------------------------

/** Sous ce pourcentage, un nutriment entièrement estimé compte comme un manque. */
export const GAP_PCT = 80;
/** Manger moins que la cible d'énergie n'est pas une carence : ces lignes restent hors de gaps. */
const NOT_A_GAP = new Set<NutrientKey>(['energy_kcal', 'carbs_g', 'fat_g']);

export interface NutritionRow {
  name: string;
  eaten: number;
  /** [min, max] si l'estimation est une fourchette ouverte. */
  range?: [number, number];
  unit: string;
  target?: number | null;
  pct?: number | null;
  /** true : certains repas n'ont pas d'estimation, le total est un minimum. */
  partial?: true;
}

const UNITS: Record<string, string> = { kcal: 'kcal', g: 'g', mg: 'mg', ug: 'µg' };
const unitOf = (k: NutrientKey) => UNITS[k.slice(k.lastIndexOf('_') + 1)] ?? '';
/** 2 chiffres après la virgule sous 10, 1 sous 100, entier au-delà. */
const tidy = (x: number) => (x >= 100 ? Math.round(x) : x >= 10 ? Math.round(x * 10) / 10 : Math.round(x * 100) / 100);

export async function getNutrition(dayInput: unknown) {
  const day = Day.parse(dayInput);
  const [profile, meals, burned] = await Promise.all([
    getProfile(),
    mealsForDays(day, day),
    query<BurnedDay & Row>('SELECT day, burned_kcal, fetched_at FROM daily_energy WHERE day BETWEEN $1 AND $2', [
      addDays(day, -BURN_WINDOW_DAYS),
      day,
    ]),
  ]);
  const { totals, coverage, meal_count } = sumNutrients(meals.map((m) => m.nutrients ?? {}));
  const year = Number(day.slice(0, 4));
  const energy = energyTarget(profile, day, burned);
  const basis: Basis = {
    weight: profile.weight_kg,
    kcal: energy.kcal,
    sex: profile.sex,
    age: profile.birth_year === null ? null : year - profile.birth_year,
  };

  const gaps: { name: string; pct: number; missing: string; certain: boolean }[] = [];
  const overLimit: string[] = [];
  const notEstimated: string[] = [];

  const row = (k: NutrientKey): NutritionRow | null => {
    const ref = REFERENCES[k];
    const t = totals[k];
    if (!t) {
      notEstimated.push(ref.label);
      return null;
    }
    const partial = (coverage[k] ?? 0) < meal_count;
    const unit = unitOf(k);
    const out: NutritionRow = { name: ref.label, eaten: tidy(t.best), unit };
    if (t.min !== t.max) out.range = [tidy(t.min), tidy(t.max)];
    if (ref.value) {
      const target = ref.value(basis);
      out.target = target === null ? null : tidy(target);
      out.pct = target === null ? null : Math.round((t.best / target) * 100);
      if (target !== null && out.pct !== null) {
        if (ref.kind === 'limit' && t.best > target) overLimit.push(ref.label);
        if (ref.kind === 'target' && !partial && !NOT_A_GAP.has(k) && out.pct < GAP_PCT) {
          // certain = même l'estimation haute reste sous la cible.
          gaps.push({ name: ref.label, pct: out.pct, missing: `${tidy(target - t.best)} ${unit}`, certain: t.max < target });
        }
      }
    }
    if (partial) out.partial = true;
    return out;
  };
  const rows = (keys: readonly NutrientKey[], kinds: Kind[]) =>
    keys.filter((k) => kinds.includes(REFERENCES[k].kind)).map(row).filter((r): r is NutritionRow => r !== null);

  const { macros, indicators, minerals, vitamins } = NUTRIENT_GROUPS;
  const tables = {
    macros: rows(macros, ['target']),
    minerals: rows(minerals, ['target']),
    vitamins: rows(vitamins, ['target']),
    limits: rows([...macros, ...indicators], ['limit']),
    info: rows([...macros, ...indicators], ['info']),
  };
  const needed = energy.basis !== null && energy.basis !== 'estimated' ? (['weight_kg', 'sex'] as const) : (['weight_kg', 'height_cm', 'birth_year', 'sex'] as const);
  return {
    day,
    in_progress: day === today(),
    meals: meals.map((m) => m.meal_type),
    // Repas principaux sans saisie (oubliés ou sautés) : le bilan ne porte alors que sur une partie de la journée.
    meals_not_logged: (['breakfast', 'lunch', 'dinner'] as const).filter((t) => !meals.some((m) => m.meal_type === t)),
    energy_basis: energy.basis,
    // Dépense déjà mesurée ce jour-là (partielle si la journée est en cours).
    burned_kcal: burned.find((b) => b.day === day)?.burned_kcal ?? null,
    profile_missing: needed.filter((k) => profile[k] === null),
    ...tables,
    gaps: gaps.sort((a, b) => a.pct - b.pct),
    over_limit: overLimit,
    not_estimated: notEstimated,
  };
}
