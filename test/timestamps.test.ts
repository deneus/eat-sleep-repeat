import request from 'supertest';
import { DateTime } from 'luxon';
import { describe, expect, it } from 'vitest';
import { scriptCtx } from '../src/audit.js';
import { upsertBipap, upsertFactors } from '../src/services/daily.js';
import { createMeal, updateMeal } from '../src/services/meals.js';
import { createPractice } from '../src/services/practices.js';
import { createWorkout } from '../src/services/workouts.js';
import { auth, r, testApp } from './helpers.js';

const ctx = scriptCtx('test');
const photoMeal = { meal_type: 'lunch', description: 'x', input_detail: 'photo_only', nutrients: { energy_kcal: r(400, 600, 500) }, confidence: 'C' };

/** Écart en secondes entre un horodatage stocké et maintenant. */
const secondsFromNow = (iso: string) => Math.abs(DateTime.fromISO(iso).diffNow('seconds').seconds);

describe('horodatage et provenance de chaque donnée', () => {
  it('repas, sport, pratique : heure de la photo, sinon du chat, sinon de réception', async () => {
    const fromPhoto = await createMeal(ctx, { ...photoMeal, eaten_at: '2026-12-10T12:41', time_source: 'photo' });
    expect(fromPhoto).toMatchObject({ eaten_at: '2026-12-10T12:41:00+01:00', time_source: 'photo' });

    const fromChat = await createMeal(ctx, { ...photoMeal, eaten_at: '2026-12-10T19:30' });
    expect(fromChat.time_source).toBe('chat');

    const noTime = await createMeal(ctx, photoMeal);
    expect(noTime.time_source).toBe('received');
    expect(secondsFromNow(noTime.eaten_at)).toBeLessThan(120);

    const moved = await updateMeal(ctx, noTime.id, { eaten_at: '2026-12-10T08:00' });
    expect(moved).toMatchObject({ time_source: 'chat', day: '2026-12-10' });

    const w = await createWorkout(ctx, { type: 'marche', duration_min: 30, intensity: 'low' });
    expect(w.time_source).toBe('received');
    const p = await createPractice(ctx, { type: 'acupressure' });
    expect(p.time_source).toBe('received');
    expect(secondsFromNow(p.done_at)).toBeLessThan(120);
  });

  it('facteurs : heure par champ, et chaque prise a une heure', async () => {
    await upsertFactors(ctx, '2026-12-10', { stress_evening: 2, recorded_at: '2026-12-10T22:00', time_source: 'chat' });
    const row = await upsertFactors(ctx, '2026-12-10', {
      caffeine_total_mg: 150,
      add_intakes: [{ name: 'Médicament X', kind: 'medication' }, { name: 'Magnésium', taken_at: '2026-12-10T21:30' }],
    });
    const ft = row.field_times as Record<string, { at: string; source: string }>;
    expect(ft.stress_evening).toEqual({ at: '2026-12-10T22:00:00+01:00', source: 'chat' });
    expect(ft.caffeine_total_mg!.source).toBe('received');
    expect(ft.intakes!.source).toBe('received');
    expect(row.time_source).toBe('received'); // dernière saisie
    const intakes = row.intakes as { name: string; taken_at: string; time_source: string }[];
    expect(intakes[0]!.time_source).toBe('received');
    expect(secondsFromNow(intakes[0]!.taken_at)).toBeLessThan(120);
    expect(intakes[1]).toMatchObject({ taken_at: '2026-12-10T21:30:00+01:00', time_source: 'chat' });
  });

  it('BiPAP : heure de la photo du résumé du matin', async () => {
    const b = await upsertBipap(ctx, '2026-12-11', { ahi: 2.1, usage_min: 412, recorded_at: '2026-12-11T07:12', time_source: 'photo' });
    expect(b).toMatchObject({ recorded_at: '2026-12-11T07:12:00+01:00', time_source: 'photo' });
    expect((b.field_times as Record<string, { source: string }>).ahi!.source).toBe('photo');
  });

  it('imports : provenance "import", heure de début obligatoire pour une séance', async () => {
    const app = testApp();
    const ok = await request(app).post('/api/v1/import/health').set(auth).send({ nights: [{ wake_date: '2026-12-01', hrv_ms: 40 }] });
    expect(ok.status).toBe(200);
    const nights = await request(app).get('/api/v1/nights').query({ from: '2026-12-01', to: '2026-12-01' }).set(auth);
    expect(nights.body.items[0].time_source).toBe('import');

    const bad = await request(app).post('/api/v1/import/health').set(auth).send({ workouts: [{ type: 'course', duration_min: 30, intensity: 'low' }] });
    expect(bad.status).toBe(422);
    expect(bad.body.errors[0].field).toBe('workouts.0.started_at');
  });
});
