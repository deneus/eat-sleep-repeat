import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { scriptCtx } from '../src/audit.js';
import { buildDailyRows, getMissingData } from '../src/services/analysis.js';
import { upsertNight } from '../src/services/daily.js';
import { auth, testApp } from './helpers.js';

const app = testApp();
const ctx = scriptCtx('test');

// Vecteurs de référence de sleep_score@1, repris des tests de Personal-GoogleHealth
// (tests/unit/sleep_score_test.go), calculés à la main depuis la définition.
describe('score de sommeil estimé (sleep_score@1)', () => {
  it('nuit de référence : 231 léger, 68 profond, 103 paradoxal, entropie 2.5, 4 éveils -> 74.66', async () => {
    const n = await upsertNight(ctx, '2026-08-25', {
      light_min: 231, deep_min: 68, rem_min: 103, hrv_entropy: 2.5, awake_count: 4,
    });
    expect(n.sleep_score_estimated).toBe(74.66);
  });

  it('nuit courte : 116 / 31 / 48, entropie 2.5, 1 éveil -> 57.38', async () => {
    const n = await upsertNight(ctx, '2026-08-26', {
      light_min: 116, deep_min: 31, rem_min: 48, hrv_entropy: 2.5, awake_count: 1,
    });
    expect(n.sleep_score_estimated).toBe(57.38);
  });

  it("n'utilise pas sleep_duration_min (qui peut compter l'éveil) et plafonne la durée à 511 min", async () => {
    const a = await upsertNight(ctx, '2026-08-27', {
      sleep_duration_min: 700, light_min: 231, deep_min: 68, rem_min: 103, hrv_entropy: 2.5, awake_count: 4,
    });
    expect(a.sleep_score_estimated).toBe(74.66);
    // 600 min endormi : bloc durée plafonné à 50 points.
    const b = await upsertNight(ctx, '2026-08-28', {
      light_min: 400, deep_min: 100, rem_min: 100, hrv_entropy: 2.5, awake_count: 0,
    });
    // 50 + 44.8830973328586 + 16.99374567545675 * 200/600 - 4.947506834105859 * 2.5 = 88.18
    expect(b.sleep_score_estimated).toBe(88.18);
  });

  it('une entrée manquante donne une absence de score, jamais un score partiel', async () => {
    const n = await upsertNight(ctx, '2026-08-29', { light_min: 231, deep_min: 68, rem_min: 103, awake_count: 4 });
    expect(n.sleep_score_estimated).toBeNull();
    const zero = await upsertNight(ctx, '2026-08-30', {
      light_min: 0, deep_min: 0, rem_min: 0, hrv_entropy: 2.5, awake_count: 0,
    });
    expect(zero.sleep_score_estimated).toBeNull();
    // Compléter l'entrée manquante plus tard (upsert partiel) fait apparaître le score.
    const done = await upsertNight(ctx, '2026-08-29', { hrv_entropy: 2.5 });
    expect(done.sleep_score_estimated).toBe(74.66);
    // Vider une entrée le fait disparaître.
    const cleared = await upsertNight(ctx, '2026-08-29', { awake_count: null });
    expect(cleared.sleep_score_estimated).toBeNull();
  });

  it('est borné à 0..100', async () => {
    const n = await upsertNight(ctx, '2026-08-31', {
      light_min: 10, deep_min: 0, rem_min: 0, hrv_entropy: 10, awake_count: 200,
    });
    expect(n.sleep_score_estimated).toBe(0);
    // Entropie nulle : la formule dépasserait 100 (environ 112), le score est plafonné.
    const high = await upsertNight(ctx, '2026-09-02', {
      light_min: 300, deep_min: 120, rem_min: 120, hrv_entropy: 0, awake_count: 0,
    });
    expect(high.sleep_score_estimated).toBe(100);
  });

  it("ne peut pas être saisi, et ne touche pas au score relevé", async () => {
    const res = await request(app).put('/api/v1/nights/2026-09-01').set(auth).send({ sleep_score_estimated: 90 });
    expect(res.status).toBe(422);
    const ok = await request(app).put('/api/v1/nights/2026-09-01').set(auth).send({
      sleep_score: 84, readiness_score: 77, light_min: 231, deep_min: 68, rem_min: 103, hrv_entropy: 2.5, awake_count: 4,
      full_awakenings: 2, time_in_bed_min: 470, respiratory_rate: 14.6,
    });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({
      sleep_score: 84, readiness_score: 77, sleep_score_estimated: 74.66,
      hrv_entropy: 2.5, awake_count: 4, full_awakenings: 2, time_in_bed_min: 470, respiratory_rate: 14.6,
    });
  });

  it("apparaît dans l'export (night_*) et les données manquantes signalent score et stades", async () => {
    await upsertNight(ctx, '2026-09-11', { readiness_score: 70, light_min: 231, deep_min: 68, rem_min: 103, hrv_entropy: 2.5, awake_count: 4 });
    await upsertNight(ctx, '2026-09-12', { readiness_score: 60 });
    const rows = await buildDailyRows('2026-09-10', '2026-09-11', 'best');
    const byDay = Object.fromEntries(rows.map((r) => [r.day, r]));
    expect(byDay['2026-09-10']!.night_sleep_score_estimated).toBe(74.66);
    expect(byDay['2026-09-10']!.night_hrv_entropy).toBe(2.5);
    const missing = await getMissingData({ from: '2026-09-10', to: '2026-09-11' });
    const d10 = missing.days.find((d) => d.day === '2026-09-10')!.missing;
    const d11 = missing.days.find((d) => d.day === '2026-09-11')!.missing;
    expect(d10).toContain('night.sleep_score(wake_date=2026-09-11)');
    expect(d10).not.toContain('night.sleep_stages(wake_date=2026-09-11)');
    expect(d11).toContain('night.sleep_stages(wake_date=2026-09-12)');
  });
});
