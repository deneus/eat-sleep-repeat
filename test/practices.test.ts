import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { scriptCtx } from '../src/audit.js';
import { buildDailyRows, getDay, type ExportRow } from '../src/services/analysis.js';
import { getCorrelations } from '../src/services/correlations.js';
import { upsertNight } from '../src/services/daily.js';
import { createPractice } from '../src/services/practices.js';
import { auth, testApp } from './helpers.js';

const ctx = scriptCtx('test');
const byDay = (rows: ExportRow[]) => Object.fromEntries(rows.map((x) => [String(x.day), x]));

describe('pratiques corporelles', () => {
  it('rattache chaque pratique au bon jour ou à la bonne nuit', async () => {
    await upsertNight(ctx, '2026-12-12', { bedtime: '2026-12-11T23:30', wake_time: '2026-12-12T07:00' });
    await upsertNight(ctx, '2026-12-13', { bedtime: '2026-12-12T23:00', wake_time: '2026-12-13T07:00', readiness_score: 68 });

    const app = testApp();
    const viaApi = await request(app).post('/api/v1/practices').set(auth).send({
      done_at: '2026-12-12T21:30', type: 'self_massage', duration_min: 10, zones: ['nuque', 'trapèzes'], description: 'Balle de massage',
    });
    expect(viaApi.status).toBe(201);
    expect(viaApi.body.day).toBe('2026-12-12');
    expect(viaApi.body.zones).toEqual(['nuque', 'trapèzes']);

    await createPractice(ctx, { done_at: '2026-12-12T22:40', type: 'acupressure', duration_min: 5, zones: ['HT7 Shen Men'] });
    // Réveil nocturne à 03:10 : rattaché à la nuit du 12 au 13, pas à la journée du 13.
    await createPractice(ctx, { done_at: '2026-12-13T03:10', type: 'acupressure', zones: ['KD1'], notes: 'rendormi vers 3h40' });
    // Respiration à 06:30 le 12, avant le réveil de 07:00 : nuit du 11 au 12.
    await createPractice(ctx, { done_at: '2026-12-12T06:30', type: 'breathing', duration_min: 5 });
    // Étirements le 13 après le réveil : journée du 13.
    await createPractice(ctx, { done_at: '2026-12-13T08:00', type: 'stretching', duration_min: 15 });

    const rows = byDay(await buildDailyRows('2026-12-11', '2026-12-13', 'best'));
    expect(rows['2026-12-11']).toMatchObject({ practices_count: 0, night_practices_count: 1 });
    expect(rows['2026-12-12']).toMatchObject({
      practices_count: 2,
      practice_min_total: 15,
      practices_acupressure: 1,
      practices_self_massage: 1,
      practices_breathing: 0,
      last_practice_end_to_bed_min: 15,
      night_practices_count: 1,
    });
    expect(rows['2026-12-13']).toMatchObject({ practices_count: 1, practices_stretching: 1 });

    const day = await getDay('2026-12-12');
    expect(day.practices.map((x) => x.type)).toEqual(['self_massage', 'acupressure']);
    expect(day.practices_during_night_after.map((x) => x.zones)).toEqual([['KD1']]);
  });

  it('les pratiques de la nuit ne sont jamais des variables explicatives', async () => {
    const res = await getCorrelations({ from: '2026-01-01', to: '2026-01-31' });
    const names = [...res.correlations, ...res.insufficient_n].map((c) => c.variable);
    expect(names).not.toContain('night_practices_count');
  });

  it('refuse un type inconnu avec la liste attendue', async () => {
    const res = await request(testApp()).post('/api/v1/practices').set(auth).send({ done_at: '2026-12-12T21:00', type: 'reiki' });
    expect(res.status).toBe(422);
    expect(res.body.errors[0].field).toBe('type');
    expect(res.body.errors[0].expected).toMatch(/acupressure/);
  });
});
