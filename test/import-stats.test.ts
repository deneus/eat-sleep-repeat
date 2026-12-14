import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { scriptCtx } from '../src/audit.js';
import { query } from '../src/db.js';
import { getCorrelations } from '../src/services/correlations.js';
import { getMissingData, getSummary } from '../src/services/analysis.js';
import { upsertFactors, upsertNight } from '../src/services/daily.js';
import { createMeal } from '../src/services/meals.js';
import { addDays } from '../src/time.js';
import { auth, r, testApp } from './helpers.js';

const app = testApp();
const ctx = scriptCtx('test');

const count = async (table: string) =>
  ((await query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`))[0]!).n;

describe('imports idempotents', () => {
  it('rejouer deux fois le même import JSON santé ne crée aucun doublon', async () => {
    const payload = {
      nights: [
        { wake_date: '2026-12-01', readiness_score: 72, hrv_ms: 40, resting_hr: 55 },
        { wake_date: '2026-12-02', readiness_score: 64, sleep_duration_min: 410 },
      ],
      workouts: [{ started_at: '2026-12-01T18:00:00+01:00', type: 'course', duration_min: 35, intensity: 'moderate' }],
      factors: [{ day: '2026-12-01', steps: 9500, daylight_min: 45 }],
    };
    const first = await request(app).post('/api/v1/import/health').set(auth).send(payload);
    expect(first.status).toBe(200);
    expect(first.body.imported.nights).toEqual({ created: 2, updated: 0 });
    const second = await request(app).post('/api/v1/import/health').set(auth).send(payload);
    expect(second.body.imported.nights).toEqual({ created: 0, updated: 2 });
    expect(second.body.imported.workouts).toEqual({ created: 0, updated: 1 });
    expect(await count('nights')).toBe(2);
    expect(await count('workouts')).toBe(1);
    expect(await count('daily_factors')).toBe(1);
    const [n] = await query<{ source: string }>("SELECT source FROM nights WHERE wake_date = '2026-12-01'");
    expect(n!.source).toBe('import_health');
  });

  it('un import ne remplace pas un champ saisi à la main qu\'il ne contient pas', async () => {
    await upsertNight(ctx, '2026-12-01', { readiness_score: 81, notes: 'saisi par Claude' });
    await request(app).post('/api/v1/import/health').set(auth).send({ nights: [{ wake_date: '2026-12-01', hrv_ms: 39 }] });
    const [n] = await query<{ readiness_score: number; hrv_ms: number; notes: string }>("SELECT * FROM nights WHERE wake_date = '2026-12-01'");
    expect(n).toMatchObject({ readiness_score: 81, hrv_ms: 39, notes: 'saisi par Claude' });
  });

  it('CSV santé (séparateur ;, décimales à virgule) rejoué deux fois', async () => {
    const csv = 'wake_date;readiness_score;hrv_ms;notes\n2026-12-03;70;38,5;ok\n2026-12-04;;41;\n';
    for (let i = 0; i < 2; i++) {
      const res = await request(app).post('/api/v1/import/health?kind=nights').set(auth).set('Content-Type', 'text/csv').send(csv);
      expect(res.status).toBe(200);
    }
    expect(await count('nights')).toBe(2);
    const rows = await query<{ wake_date: string; readiness_score: number | null; hrv_ms: number }>('SELECT wake_date, readiness_score, hrv_ms FROM nights ORDER BY wake_date');
    expect(rows).toEqual([
      { wake_date: '2026-12-03', readiness_score: 70, hrv_ms: 38.5 },
      { wake_date: '2026-12-04', readiness_score: null, hrv_ms: 41 },
    ]);
  });

  it('CSV invalide : erreur par ligne, rien n\'est importé', async () => {
    const csv = 'wake_date,readiness_score\n2026-12-03,70\n2026-12-04,180\n';
    const res = await request(app).post('/api/v1/import/health?kind=nights').set(auth).set('Content-Type', 'text/csv').send(csv);
    expect(res.status).toBe(422);
    expect(res.body.errors[0].field).toBe('ligne 3 : readiness_score');
    expect(await count('nights')).toBe(0);
  });

  it('CSV sans kind : erreur explicite', async () => {
    const res = await request(app).post('/api/v1/import/health').set(auth).set('Content-Type', 'text/csv').send('wake_date\n2026-12-03\n');
    expect(res.status).toBe(422);
    expect(res.body.errors[0].field).toBe('kind');
  });

  it('import BiPAP CSV rejoué deux fois', async () => {
    const csv = 'wake_date,usage_min,ahi,leak_avg,leak_p95,pressure_avg\n2026-12-01,420,1.8,6,22,9.4\n2026-12-02,380,3.1,8,30,9.9\n';
    for (let i = 0; i < 2; i++) {
      const res = await request(app).post('/api/v1/import/bipap').set(auth).set('Content-Type', 'text/csv').send(csv);
      expect(res.status).toBe(200);
    }
    expect(await count('bipap_nights')).toBe(2);
    const json = await request(app).post('/api/v1/import/bipap').set(auth).send({ nights: [{ wake_date: '2026-12-01', ahi: 2 }] });
    expect(json.body.imported.bipap).toEqual({ created: 0, updated: 1 });
    expect(await count('bipap_nights')).toBe(2);
  });
});

describe('statistiques', () => {
  async function seedDays(n: number, start = '2026-01-01') {
    for (let i = 0; i < n; i++) {
      const day = addDays(start, i);
      const caffeine = (i * 37) % 300; // pseudo-aléatoire déterministe
      await createMeal(ctx, {
        eaten_at: `${day}T19:00`,
        meal_type: 'dinner',
        description: 'dîner',
        input_detail: 'photo_only',
        nutrients: { energy_kcal: r(500, 900, 700), caffeine_mg: r(0, caffeine + 1, caffeine) },
        confidence: 'C',
      });
      await upsertFactors(ctx, day, { caffeine_total_mg: caffeine, stress_evening: i % 4 });
      // Score d'aptitude décroissant avec la caféine du jour J (nuit J -> J+1).
      await upsertNight(ctx, addDays(day, 1), { readiness_score: Math.round(90 - caffeine / 10) });
    }
  }

  it('refuse de conclure si n < 20', async () => {
    await seedDays(10);
    const res = await getCorrelations({ from: '2026-01-01', to: '2026-01-31' });
    expect(res.conclusive).toBe(false);
    expect(res.correlations).toEqual([]);
    expect(res.verdict).toMatch(/Pas de conclusion/);
    expect(res.insufficient_n.find((x) => x.variable === 'caffeine_total_mg')?.n).toBe(10);
  });

  it('trouve la relation caféine (jour J) / score d\'aptitude (nuit J -> J+1)', async () => {
    await seedDays(30);
    const res = await getCorrelations({ from: '2026-01-01', to: '2026-01-30' });
    expect(res.conclusive).toBe(true);
    const caf = res.correlations.find((c) => c.variable === 'caffeine_total_mg')!;
    expect(caf.n).toBe(30);
    expect(caf.rho!).toBeLessThan(-0.98);
    expect(caf.ci95![1]).toBeLessThan(0);
    expect(caf.ci_excludes_zero).toBe(true);
    // Les mesures de la même nuit ne sont jamais des variables explicatives.
    expect(res.correlations.some((c) => c.variable.startsWith('night_'))).toBe(false);
  });

  it('résumé et données manquantes', async () => {
    await seedDays(3, '2026-02-01');
    const summary = await getSummary({ from: '2026-02-01', to: '2026-02-04' });
    expect(summary.days).toBe(4);
    expect(summary.complete_days).toBe(3);
    expect(summary.good_nights + summary.bad_nights).toBe(3);
    expect(summary.nights_without_readiness).toBe(1);
    const missing = await getMissingData({ from: '2026-02-01', to: '2026-02-04' });
    const d4 = missing.days.find((d) => d.day === '2026-02-04')!;
    expect(d4.missing).toContain('meals');
    expect(d4.missing).toContain('factors');
    expect(d4.missing).toContain('night(wake_date=2026-02-05)');
    const d1 = missing.days.find((d) => d.day === '2026-02-01')!;
    expect(d1.missing).toContain('bipap(wake_date=2026-02-02)');
    expect(d1.missing).toContain('night.bedtime(wake_date=2026-02-02)');
  });
});
