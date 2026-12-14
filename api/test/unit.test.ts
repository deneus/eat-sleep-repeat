import { describe, expect, it } from 'vitest';
import { MealCreate, Nutrients, RecipeCreate } from '../src/schemas.js';
import { scaleNutrients, sumNutrients } from '../src/nutrients.js';
import { addDays, dayRange, localDay, normalizeTimestamp, pgTimestampToIso } from '../src/time.js';
import { ranks, spearman, spearmanCI } from '../src/services/correlations.js';
import { moonForNightAfter } from '../src/moon.js';
import { r } from './helpers.js';

describe('temps et fuseau Europe/Amsterdam', () => {
  it('lit une heure sans décalage comme heure locale', () => {
    expect(normalizeTimestamp('2026-12-12T19:30')).toBe('2026-12-12T19:30:00+01:00');
    expect(normalizeTimestamp('2026-07-12T19:30')).toBe('2026-07-12T19:30:00+02:00');
  });
  it('respecte un décalage explicite', () => {
    expect(normalizeTimestamp('2026-12-12T23:30:00Z')).toBe('2026-12-13T00:30:00+01:00');
  });
  it('calcule le jour local, y compris après minuit UTC', () => {
    expect(localDay('2026-12-12T23:30:00Z')).toBe('2026-12-13');
    expect(localDay('2026-07-12T22:30:00Z')).toBe('2026-07-13');
    expect(localDay('2026-07-12T21:59:00Z')).toBe('2026-07-12');
  });
  it('gère le passage à l\'heure d\'été (29 mars 2026) : 02:30 local est inexistant', () => {
    // 01:30 UTC = 03:30 CEST, le 29
    expect(localDay('2026-03-29T01:30:00Z')).toBe('2026-03-29');
    expect(normalizeTimestamp('2026-03-29T02:30')).toBe('2026-03-29T03:30:00+02:00');
  });
  it('gère le passage à l\'heure d\'hiver (25 octobre 2026) : 02:30 local est ambigu', () => {
    const t = normalizeTimestamp('2026-10-25T02:30');
    expect(t.startsWith('2026-10-25T02:30:00')).toBe(true);
    expect(localDay(t)).toBe('2026-10-25');
  });
  it('ajoute des jours calendaires, jamais 24 h', () => {
    expect(addDays('2026-03-28', 1)).toBe('2026-03-29');
    expect(addDays('2026-03-29', 1)).toBe('2026-03-30');
    expect(addDays('2026-10-25', 1)).toBe('2026-10-26');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(dayRange('2026-03-28', '2026-03-31')).toEqual(['2026-03-28', '2026-03-29', '2026-03-30', '2026-03-31']);
  });
  it('convertit la sortie timestamptz de PostgreSQL', () => {
    expect(pgTimestampToIso('2026-12-12 18:30:00+00')).toBe('2026-12-12T19:30:00+01:00');
    expect(pgTimestampToIso('2026-07-12 18:30:00.5+00')).toBe('2026-07-12T20:30:00.500+02:00');
  });
});

describe('nutriments', () => {
  it('accepte une fourchette valide et refuse min > best', () => {
    expect(Nutrients.safeParse({ protein_g: r(20, 30, 25) }).success).toBe(true);
    const bad = Nutrients.safeParse({ protein_g: r(20, 30, 35) });
    expect(bad.success).toBe(false);
  });
  it('refuse une clé inconnue', () => {
    const res = Nutrients.safeParse({ vitamin_z: r(1, 2, 1) });
    expect(res.success).toBe(false);
  });
  it('impose min différent de max en confiance C (sauf 0)', () => {
    const base = { eaten_at: '2026-12-10T12:00', meal_type: 'lunch', description: 'x', input_detail: 'photo_only', confidence: 'C' };
    expect(MealCreate.safeParse({ ...base, nutrients: { energy_kcal: r(500, 500, 500) } }).success).toBe(false);
    expect(MealCreate.safeParse({ ...base, nutrients: { energy_kcal: r(400, 600, 500), caffeine_mg: r(0, 0, 0) } }).success).toBe(true);
    expect(RecipeCreate.safeParse({ name: 'x', nutrients_per_serving: { fat_g: r(5, 5, 5) }, confidence: 'C' }).success).toBe(false);
  });
  it('exige nutrients sans recipe_id', () => {
    const res = MealCreate.safeParse({ eaten_at: '2026-12-10T12:00', meal_type: 'lunch', description: 'x', input_detail: 'photo_only' });
    expect(res.success).toBe(false);
    expect(JSON.stringify(res.error?.issues)).toMatch(/nutrients/);
  });
  it('additionne min, max et best séparément', () => {
    const t = sumNutrients([{ energy_kcal: r(100, 200, 150) }, { energy_kcal: r(300, 400, 350), fat_g: r(1, 2, 1.5) }]);
    expect(t.totals.energy_kcal).toEqual(r(400, 600, 500));
    expect(t.totals.fat_g).toEqual(r(1, 2, 1.5));
    expect(t.coverage).toEqual({ energy_kcal: 2, fat_g: 1 });
  });
  it('multiplie par les portions', () => {
    expect(scaleNutrients({ protein_g: r(10, 12, 11) }, 1.5)).toEqual({ protein_g: r(15, 18, 16.5) });
  });
});

describe('Spearman', () => {
  it('rangs moyens pour les ex aequo', () => {
    expect(ranks([10, 20, 20, 30])).toEqual([1, 2.5, 2.5, 4]);
  });
  it('rho = 1 pour une relation monotone, -1 inversée', () => {
    expect(spearman([1, 2, 3, 4, 5], [2, 4, 8, 16, 32])).toBeCloseTo(1);
    expect(spearman([1, 2, 3, 4, 5], [5, 4, 3, 2, 1])).toBeCloseTo(-1);
  });
  it('valeur de référence (exemple classique, rho = -0.1758)', () => {
    // QI / heures de télé (exemple Wikipédia "Spearman's rank correlation coefficient")
    const iq = [106, 100, 86, 101, 99, 103, 97, 113, 112, 110];
    const tv = [7, 27, 2, 50, 28, 29, 20, 12, 6, 17];
    expect(spearman(iq, tv)).toBeCloseTo(-0.1758, 3);
  });
  it('variable constante : pas de rho', () => {
    expect(spearman([1, 1, 1, 1], [1, 2, 3, 4])).toBeNull();
  });
  it('intervalle de confiance qui contient rho et se resserre avec n', () => {
    const ci20 = spearmanCI(0.5, 20)!;
    const ci100 = spearmanCI(0.5, 100)!;
    expect(ci20[0]).toBeLessThan(0.5);
    expect(ci20[1]).toBeGreaterThan(0.5);
    expect(ci100[1] - ci100[0]).toBeLessThan(ci20[1] - ci20[0]);
  });
});

describe('lune', () => {
  it('pleine lune du 25 janvier 2024 (17:54 UTC) : illumination proche de 1, phase proche de 0.5', () => {
    const m = moonForNightAfter('2024-01-25');
    expect(m.moon_illumination).toBeGreaterThan(0.97);
    expect(Math.abs(m.moon_phase - 0.5)).toBeLessThan(0.03);
  });
  it('nouvelle lune du 11 janvier 2024 (11:57 UTC) : illumination proche de 0', () => {
    const m = moonForNightAfter('2024-01-10');
    expect(m.moon_illumination).toBeLessThan(0.03);
  });
});
