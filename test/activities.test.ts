import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { scriptCtx } from '../src/audit.js';
import { buildDailyRows, getDay, type ExportRow } from '../src/services/analysis.js';
import { createActivity } from '../src/services/activities.js';
import { upsertNight } from '../src/services/daily.js';
import { auth, testApp } from './helpers.js';

const ctx = scriptCtx('test');
const byDay = (rows: ExportRow[]) => Object.fromEntries(rows.map((x) => [String(x.day), x]));

describe('activités de la soirée (20h -> coucher)', () => {
  it('découpe la soirée, estime les fins manquantes, ignore avant 20h et après le coucher', async () => {
    await upsertNight(ctx, '2026-12-13', { bedtime: '2026-12-12T23:15', wake_time: '2026-12-13T07:00' });
    await createActivity(ctx, { started_at: '2026-12-12T19:00', type: 'work', duration_min: 60 }); // finit à 20h : hors soirée
    await createActivity(ctx, { started_at: '2026-12-12T19:30', type: 'computer', duration_min: 60 }); // 30 min après 20h
    await createActivity(ctx, { started_at: '2026-12-12T20:30', type: 'tv', stimulation: 'high', description: 'thriller' }); // -> 22:00
    await createActivity(ctx, { started_at: '2026-12-12T22:00', type: 'reading', stimulation: 'low' }); // -> coucher 23:15
    await createActivity(ctx, { started_at: '2026-12-13T01:00', type: 'phone' }); // après le coucher

    const rows = byDay(await buildDailyRows('2026-12-12', '2026-12-12', 'best'));
    expect(rows['2026-12-12']).toMatchObject({
      evening_activities_count: 3,
      evening_activities_unknown_duration: 0,
      evening_screen_min: 120,
      evening_high_stimulation_min: 90,
      evening_tv_min: 90,
      evening_computer_min: 30,
      evening_reading_min: 75,
      evening_work_min: 0,
      evening_phone_min: 0,
      last_screen_end_to_bed_min: 75,
    });

    const day = await getDay('2026-12-12');
    expect(day.evening.end_is_bedtime).toBe(true);
    const tv = day.evening.segments.find((s) => s.activity.type === 'tv')!;
    expect(tv).toMatchObject({ evening_min: 90, end_estimated: true });
  });

  it('après minuit mais avant le coucher : compte pour la soirée de la veille', async () => {
    await upsertNight(ctx, '2026-12-16', { bedtime: '2026-12-16T00:40' });
    await createActivity(ctx, { started_at: '2026-12-16T00:10', type: 'phone' });
    const rows = byDay(await buildDailyRows('2026-12-15', '2026-12-16', 'best'));
    expect(rows['2026-12-15']).toMatchObject({ evening_phone_min: 30, evening_screen_min: 30, last_screen_end_to_bed_min: 0 });
    expect(rows['2026-12-16']!.evening_activities_count).toBe(0);
  });

  it('coucher inconnu : la durée reste inconnue au lieu d\'être inventée', async () => {
    await createActivity(ctx, { started_at: '2026-12-14T21:00', type: 'phone' });
    const rows = byDay(await buildDailyRows('2026-12-14', '2026-12-14', 'best'));
    expect(rows['2026-12-14']).toMatchObject({
      evening_activities_count: 1,
      evening_activities_unknown_duration: 1,
      evening_screen_min: 0,
      last_screen_end_to_bed_min: null,
    });
  });

  it('API : création, fin avant début refusée, type inconnu refusé', async () => {
    const app = testApp();
    const ok = await request(app).post('/api/v1/activities').set(auth).send({ started_at: '2026-12-12T21:00', ended_at: '2026-12-12T22:00', type: 'social' });
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({ day: '2026-12-12', time_source: 'chat' });
    const bad = await request(app).post('/api/v1/activities').set(auth).send({ started_at: '2026-12-12T21:00', ended_at: '2026-12-12T20:00', type: 'social' });
    expect(bad.status).toBe(422);
    expect(bad.body.errors[0].field).toBe('ended_at');
    const badType = await request(app).post('/api/v1/activities').set(auth).send({ type: 'netflix' });
    expect(badType.status).toBe(422);
    expect(badType.body.errors[0].expected).toMatch(/tv/);
  });
});
