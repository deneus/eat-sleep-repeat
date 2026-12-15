import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { scriptCtx } from '../src/audit.js';
import { query } from '../src/db.js';
import { NUTRIENT_KEYS } from '../src/schemas.js';
import { createMeal } from '../src/services/meals.js';
import { REFERENCES, energyTarget, getNutrition, setProfile, type NutritionRow } from '../src/services/nutrition.js';
import { today } from '../src/time.js';
import { auth, r, testApp } from './helpers.js';

const ctx = scriptCtx('test');
const DAY = '2026-12-10';
const meal = (at: string, nutrients: Record<string, unknown>) =>
  createMeal(ctx, { eaten_at: `${DAY}T${at}`, meal_type: 'lunch', description: 'repas', input_detail: 'photo_plus_notes', confidence: 'B', nutrients });
const find = (rows: NutritionRow[], name: string) => rows.find((x) => x.name === name);

describe('bilan nutritionnel', () => {
  it('a une référence pour chaque nutriment du schéma', () => {
    expect(Object.keys(REFERENCES).sort()).toEqual([...NUTRIENT_KEYS].sort());
  });

  it('cible les protéines à 1 g par kg de poids', async () => {
    await setProfile(ctx, { weight_kg: 80 });
    await meal('12:00', { protein_g: r(30, 50, 40) });
    const n = await getNutrition(DAY);
    expect(find(n.macros, 'Protéines')).toEqual({ name: 'Protéines', eaten: 40, range: [30, 50], unit: 'g', target: 80, pct: 50 });
    expect(n.gaps).toEqual([{ name: 'Protéines', pct: 50, missing: '40 g', certain: true }]);
  });

  it('ne confond jamais un nutriment inconnu avec un manque', async () => {
    await setProfile(ctx, { weight_kg: 80, sex: 'male' });
    await meal('12:00', { protein_g: r(80, 80, 80), magnesium_mg: r(50, 50, 50), vit_c_mg: r(20, 20, 20) });
    await meal('19:00', { protein_g: r(10, 10, 10), vit_c_mg: r(10, 10, 10) });
    const n = await getNutrition(DAY);
    // Magnésium : 1 repas sur 2 -> minimum, hors de gaps malgré 14 %.
    expect(find(n.minerals, 'Magnésium')).toMatchObject({ eaten: 50, pct: 14, partial: true });
    expect(n.gaps.map((g) => g.name)).toEqual(['Vitamine C']);
    // Vitamine D : jamais estimée -> pas de ligne, pas de 0 %.
    expect(n.not_estimated).toContain('Vitamine D');
    expect(find(n.vitamins, 'Vitamine D')).toBeUndefined();
  });

  it('signale un manque incertain quand la fourchette haute atteint la cible', async () => {
    await meal('12:00', { fiber_g: r(10, 30, 15) });
    expect((await getNutrition(DAY)).gaps).toEqual([{ name: 'Fibres', pct: 60, missing: '10 g', certain: false }]);
  });

  it('traite le sodium comme une limite et les sucres totaux sans pourcentage', async () => {
    await meal('12:00', { sodium_mg: r(2500, 2500, 2500), sugars_g: r(90, 90, 90) });
    const n = await getNutrition(DAY);
    expect(find(n.limits, 'Sodium')).toMatchObject({ target: 2000, pct: 125 });
    expect(n.over_limit).toEqual(['Sodium']);
    expect(n.gaps).toEqual([]);
    expect(find(n.info, 'Sucres totaux')).toEqual({ name: 'Sucres totaux', eaten: 90, unit: 'g' });
  });

  it('sans profil : cibles dépendantes à null et champs à demander', async () => {
    await meal('12:00', { protein_g: r(40, 40, 40), iron_mg: r(5, 5, 5), carbs_g: r(100, 100, 100), vit_b12_ug: r(1, 1, 1) });
    const n = await getNutrition(DAY);
    expect(n.profile_missing).toEqual(['weight_kg', 'height_cm', 'birth_year', 'sex']);
    expect(find(n.macros, 'Protéines')).toMatchObject({ target: null, pct: null });
    expect(find(n.macros, 'Glucides')).toMatchObject({ target: null, pct: null });
    expect(find(n.minerals, 'Fer')).toMatchObject({ target: null, pct: null });
    expect(find(n.vitamins, 'Vitamine B12')).toMatchObject({ target: 4, pct: 25 });
  });

  it("estime l'énergie, ou prend la cible choisie", async () => {
    const p = { weight_kg: 80, height_cm: 180, birth_year: 1986, sex: 'male' as const, energy_target_kcal: null };
    // (800 + 1125 - 200 + 5) x 1,6 = 2768
    expect(energyTarget(p, DAY)).toEqual({ kcal: 2770, basis: 'estimated' });
    expect(energyTarget({ ...p, energy_target_kcal: 2200 }, DAY)).toEqual({ kcal: 2200, basis: 'chosen' });
    await setProfile(ctx, { weight_kg: 80, sex: 'male', energy_target_kcal: 2000 });
    await meal('12:00', { energy_kcal: r(1000, 1000, 1000), fat_g: r(20, 20, 20) });
    const n = await getNutrition(DAY);
    expect(n.profile_missing).toEqual([]);
    expect(find(n.macros, 'Énergie')).toMatchObject({ target: 2000, pct: 50 });
    expect(find(n.macros, 'Lipides')).toMatchObject({ target: 61.1, pct: 33 });
    // Manger moins que la cible d'énergie n'est pas une carence.
    expect(n.gaps).toEqual([]);
  });

  it('cible = dépense de la montre : jour fini, sinon moyenne, sinon formule', () => {
    const p = { weight_kg: 80, height_cm: 180, birth_year: 1986, sex: 'male' as const, energy_target_kcal: null };
    const b = (day: string, burned_kcal: number, fetched = '2026-12-12T09:00:00+01:00') => ({ day, burned_kcal, fetched_at: fetched });
    const week = ['2026-12-05', '2026-12-06', '2026-12-07', '2026-12-08', '2026-12-09'].map((d, i) => b(d, 2400 + i * 100));
    expect(energyTarget(p, DAY, [...week, b(DAY, 3104)])).toEqual({ kcal: 3100, basis: 'measured' });
    // Lue le jour même : partielle, donc moyenne des jours précédents.
    expect(energyTarget(p, DAY, [...week, b(DAY, 2500, `${DAY}T18:00:00+01:00`)])).toEqual({ kcal: 2600, basis: 'measured_avg' });
    // Sous le métabolisme de base (1730) : montre non portée, jour ignoré ; il reste 4 jours, trop peu.
    expect(energyTarget(p, DAY, [...week.slice(1), b('2026-12-04', 1300)])).toEqual({ kcal: 2770, basis: 'estimated' });
    // Hors de la fenêtre de 14 jours.
    expect(energyTarget(p, '2026-12-30', week).basis).toBe('estimated');
    expect(energyTarget({ ...p, energy_target_kcal: 2200 }, DAY, week).basis).toBe('chosen');
  });

  it('jour vide et jour en cours', async () => {
    const empty = await getNutrition(DAY);
    expect(empty).toMatchObject({ in_progress: false, meals: [], meals_not_logged: ['breakfast', 'lunch', 'dinner'], macros: [], gaps: [] });
    await meal('12:00', { protein_g: r(10, 10, 10) });
    expect((await getNutrition(DAY)).meals_not_logged).toEqual(['breakfast', 'dinner']);
    expect(empty.not_estimated).toHaveLength(NUTRIENT_KEYS.length);
    expect((await getNutrition(today())).in_progress).toBe(true);
  });

  it('API : profil partiel, audité, validé', async () => {
    const app = testApp();
    await request(app).put('/api/v1/profile').set(auth).send({ weight_kg: 80, sex: 'male' }).expect(200);
    await request(app).put('/api/v1/profile').set(auth).send({ weight_kg: 79.5 }).expect(200);
    const got = await request(app).get('/api/v1/profile').set(auth).expect(200);
    expect(got.body).toMatchObject({ weight_kg: 79.5, sex: 'male', height_cm: null });
    const bad = await request(app).put('/api/v1/profile').set(auth).send({ weight_kg: 5 });
    expect(bad.status).toBeGreaterThanOrEqual(400);
    expect(bad.status).toBeLessThan(500);
    expect(await query("SELECT 1 FROM audit_log WHERE entity = 'profile'")).toHaveLength(2);
    const n = await request(app).get(`/api/v1/days/${DAY}/nutrition`).set(auth).expect(200);
    expect(n.body.day).toBe(DAY);
    await request(app).get('/api/v1/profile').expect(401);
  });
});
