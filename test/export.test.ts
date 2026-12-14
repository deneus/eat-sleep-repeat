import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { scriptCtx } from '../src/audit.js';
import { buildDailyRows, getDay, type ExportRow } from '../src/services/analysis.js';
import { upsertBipap, upsertFactors, upsertNight } from '../src/services/daily.js';
import { createMeal } from '../src/services/meals.js';
import { createWorkout } from '../src/services/workouts.js';
import { auth, r, testApp } from './helpers.js';

const ctx = scriptCtx('test');

const meal = (eaten_at: string, meal_type: string, kcal: number) =>
  createMeal(ctx, {
    eaten_at,
    meal_type,
    description: `${meal_type} ${eaten_at}`,
    input_detail: 'photo_plus_notes',
    nutrients: { energy_kcal: r(kcal * 0.9, kcal * 1.1, kcal) },
    confidence: 'B',
  });

function byDay(rows: ExportRow[]): Record<string, ExportRow> {
  return Object.fromEntries(rows.map((x) => [String(x.day), x]));
}

describe('export journalier : alignement jour J -> nuit J+1', () => {
  it('aligne correctement autour du passage à l\'heure d\'été (nuit du 28 au 29 mars 2026)', async () => {
    await meal('2026-03-28T08:00', 'breakfast', 500);
    await meal('2026-03-28T19:30', 'dinner', 1000);
    await upsertFactors(ctx, '2026-03-28', { stress_evening: 2, last_caffeine_at: '2026-03-28T15:30' });
    await createWorkout(ctx, { started_at: '2026-03-28T17:00', type: 'course', duration_min: 30, intensity: 'high' });
    // Nuit du 28 au 29 : coucher en CET (+01:00), réveil en CEST (+02:00), nuit raccourcie d'une heure.
    await upsertNight(ctx, '2026-03-29', { bedtime: '2026-03-28T23:30', wake_time: '2026-03-29T07:30', readiness_score: 80 });
    await upsertBipap(ctx, '2026-03-29', { ahi: 1.2 });
    await upsertNight(ctx, '2026-03-30', { readiness_score: 60 });
    // Nuit du 27 au 28 : ne doit PAS apparaître sur la ligne du 28.
    await upsertNight(ctx, '2026-03-28', { readiness_score: 99 });

    const rows = byDay(await buildDailyRows('2026-03-27', '2026-03-30', 'best'));
    const d28 = rows['2026-03-28']!;
    expect(d28.night_wake_date).toBe('2026-03-29');
    expect(d28.night_readiness_score).toBe(80);
    expect(d28.good_night).toBe(true);
    expect(d28.bipap_ahi).toBe(1.2);
    expect(d28.energy_kcal_best).toBe(1500);
    expect(d28.dinner_share_kcal).toBeCloseTo(0.667, 3);
    expect(d28.last_meal_to_bed_min).toBe(240);
    expect(d28.last_caffeine_to_bed_min).toBe(480);
    expect(d28.last_workout_end_to_bed_min).toBe(360);
    expect(d28.workout_min_high).toBe(30);
    expect(d28.stress_evening).toBe(2);
    expect(typeof d28.moon_illumination).toBe('number');

    expect(rows['2026-03-29']!.night_wake_date).toBe('2026-03-30');
    expect(rows['2026-03-29']!.night_readiness_score).toBe(60);
    expect(rows['2026-03-29']!.good_night).toBe(false);
    expect(rows['2026-03-27']!.night_readiness_score).toBe(99);
    expect(rows['2026-03-30']!.night_readiness_score).toBeNull();
    expect(Object.keys(rows)).toEqual(['2026-03-27', '2026-03-28', '2026-03-29', '2026-03-30']);
  });

  it('passage à l\'heure d\'hiver (25 octobre 2026) et collation après minuit', async () => {
    await meal('2026-10-24T19:00', 'dinner', 800);
    // Collation à 00:15 le 25 (date locale 25) avant un coucher à 00:45 : elle compte
    // pour le délai dernier repas - coucher de la nuit du 24 au 25, mais dans les totaux du 25.
    await meal('2026-10-25T00:15', 'snack', 200);
    // 02:30Z = 03:30 CET (après le retour à l'heure d'hiver) : jour local 25.
    await meal('2026-10-25T02:30:00Z', 'snack', 100);
    await upsertNight(ctx, '2026-10-25', { bedtime: '2026-10-25T00:45', wake_time: '2026-10-25T08:00', readiness_score: 71 });

    const rows = byDay(await buildDailyRows('2026-10-24', '2026-10-25', 'range'));
    const d24 = rows['2026-10-24']!;
    expect(d24.night_wake_date).toBe('2026-10-25');
    expect(d24.night_readiness_score).toBe(71);
    expect(d24.good_night).toBe(true);
    expect(d24.last_meal_at).toBe('2026-10-25T00:15:00+02:00');
    expect(d24.last_meal_to_bed_min).toBe(30);
    expect(d24.energy_kcal_best).toBe(800);
    expect(d24.energy_kcal_min).toBe(720);
    expect(d24.energy_kcal_max).toBe(880);
    expect(rows['2026-10-25']!.energy_kcal_best).toBe(300);
    expect(rows['2026-10-25']!.meals_count).toBe(2);
  });

  it('une collation d\'avant le réveil appartient à la nuit précédente', async () => {
    await upsertNight(ctx, '2026-11-02', { bedtime: '2026-11-02T01:00', wake_time: '2026-11-02T07:00' });
    await meal('2026-11-02T00:30', 'snack', 150);
    await upsertNight(ctx, '2026-11-03', { bedtime: '2026-11-02T23:00', wake_time: '2026-11-03T07:00' });
    const rows = byDay(await buildDailyRows('2026-11-01', '2026-11-02', 'best'));
    expect(rows['2026-11-01']!.last_meal_to_bed_min).toBe(30);
    expect(rows['2026-11-02']!.last_meal_at).toBeNull();
    expect(rows['2026-11-02']!.last_meal_to_bed_min).toBeNull();
  });

  it('GET /days/{day} renvoie la nuit suivante et la nuit précédente', async () => {
    await upsertNight(ctx, '2026-12-11', { readiness_score: 55 });
    await upsertNight(ctx, '2026-12-10', { readiness_score: 77 });
    const day = await getDay('2026-12-10');
    expect(day.night_after?.wake_date).toBe('2026-12-11');
    expect(day.night_before?.wake_date).toBe('2026-12-10');
    expect(day.good_night).toBe(false);
  });

  it('export CSV : une ligne par jour, en-têtes stables', async () => {
    await meal('2026-12-10T12:00', 'lunch', 600);
    await upsertNight(ctx, '2026-12-11', { readiness_score: 75 });
    const res = await request(testApp())
      .get('/api/v1/export/daily')
      .query({ from: '2026-12-09', to: '2026-12-11', format: 'csv' })
      .set(auth);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/csv/);
    const lines = res.text.trim().split('\n');
    expect(lines).toHaveLength(4);
    const header = lines[0]!.split(',');
    expect(header.slice(0, 4)).toEqual(['day', 'weekday', 'moon_phase', 'moon_illumination']);
    const line10 = lines[2]!.split(',');
    expect(line10[0]).toBe('2026-12-10');
    expect(line10[header.indexOf('night_readiness_score')]).toBe('75');
    expect(line10[header.indexOf('good_night')]).toBe('1');
    expect(line10[header.indexOf('energy_kcal_best')]).toBe('600');
  });
});
