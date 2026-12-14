import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { query } from '../src/db.js';
import { MCP_TOKEN, auth, r, testApp } from './helpers.js';

const app = testApp();

describe('API : authentification', () => {
  it('sonde /health publique et sans données', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });
  it('refuse sans jeton, avec un mauvais jeton, ou avec le jeton MCP', async () => {
    for (const headers of [{}, { Authorization: 'Bearer nope' }, { Authorization: `Bearer ${MCP_TOKEN}` }]) {
      const res = await request(app).get('/api/v1/recipes').set(headers);
      expect(res.status).toBe(401);
      expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
      expect(res.body.status).toBe(401);
    }
  });
  it('accepte plusieurs jetons (rotation)', async () => {
    const { buildApp } = await import('../src/app.js');
    const newToken = 'n'.repeat(40);
    const rotated = buildApp({
      API_TOKENS: ['o'.repeat(40), newToken],
      MCP_TOKENS: [MCP_TOKEN],
      TRUST_PROXY: 'false',
      RATE_LIMIT_PER_MIN: 1000,
      AUTH_FAILURES_PER_15MIN: 1000,
    });
    expect((await request(rotated).get('/api/v1/recipes').set({ Authorization: `Bearer ${newToken}` })).status).toBe(200);
    expect((await request(rotated).get('/api/v1/recipes').set({ Authorization: `Bearer ${'o'.repeat(40)}` })).status).toBe(200);
  });
  it('bloque après trop d\'échecs d\'authentification', async () => {
    const { buildApp } = await import('../src/app.js');
    const strict = buildApp({
      API_TOKENS: ['o'.repeat(40)],
      MCP_TOKENS: [MCP_TOKEN],
      TRUST_PROXY: 'false',
      RATE_LIMIT_PER_MIN: 1000,
      AUTH_FAILURES_PER_15MIN: 3,
    });
    for (let i = 0; i < 3; i++) expect((await request(strict).get('/api/v1/recipes')).status).toBe(401);
    expect((await request(strict).get('/api/v1/recipes')).status).toBe(429);
  });
});

describe('API : recettes et repas', () => {
  it('CRUD recette, recherche sans accents, suppression logique', async () => {
    const created = await request(app)
      .post('/api/v1/recipes')
      .set(auth)
      .send({ name: 'Bœuf bourguignon', aliases: ['bourguignon'], servings: 6, nutrients_per_serving: { energy_kcal: r(500, 600, 550) }, confidence: 'B', tags: ['mijoté'] });
    expect(created.status).toBe(201);
    const id = created.body.id;

    const search = await request(app).get('/api/v1/recipes/search').query({ q: 'mijote' }).set(auth);
    expect(search.body.items).toHaveLength(1);

    const dup = await request(app).post('/api/v1/recipes').set(auth).send({ name: 'BŒUF BOURGUIGNON', nutrients_per_serving: {}, confidence: 'B' });
    expect(dup.status).toBe(409);
    expect(dup.body.errors[0].field).toBe('name');

    const patched = await request(app).patch(`/api/v1/recipes/${id}`).set(auth).send({ servings: 8, notes: null });
    expect(patched.status).toBe(200);
    expect(patched.body.servings).toBe(8);
    expect(patched.body.name).toBe('Bœuf bourguignon');

    expect((await request(app).delete(`/api/v1/recipes/${id}`).set(auth)).status).toBe(200);
    expect((await request(app).get(`/api/v1/recipes/${id}`).set(auth)).status).toBe(404);
    const [row] = await query<{ deleted_at: string | null }>('SELECT deleted_at FROM recipes WHERE id = $1', [id]);
    expect(row!.deleted_at).not.toBeNull();
  });

  it('erreurs de validation en problem+json avec champ fautif et valeur attendue', async () => {
    const res = await request(app)
      .post('/api/v1/meals')
      .set(auth)
      .send({ eaten_at: '2026-12-10T12:00', meal_type: 'brunch', description: 'x', input_detail: 'photo_only', nutrients: { energy_kcal: r(1, 2, 3) }, confidence: 'B', extra: 1 });
    expect(res.status).toBe(422);
    expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
    const fields = res.body.errors.map((e: { field: string }) => e.field);
    expect(fields).toContain('meal_type');
    expect(fields).toContain('extra');
    expect(fields).toContain('nutrients.energy_kcal');
    const mealType = res.body.errors.find((e: { field: string }) => e.field === 'meal_type');
    expect(mealType.expected).toMatch(/breakfast/);
  });

  it('JSON invalide : 400 ; mauvais type de contenu : 415', async () => {
    const bad = await request(app).post('/api/v1/meals').set(auth).set('Content-Type', 'application/json').send('{"a":');
    expect(bad.status).toBe(400);
    const wrong = await request(app).post('/api/v1/meals').set(auth).set('Content-Type', 'text/plain').send('x');
    expect(wrong.status).toBe(415);
  });

  it('repas depuis une recette, modification des portions, pagination par curseur', async () => {
    const rec = await request(app).post('/api/v1/recipes').set(auth).send({ name: 'Soupe', nutrients_per_serving: { energy_kcal: r(180, 220, 200) }, confidence: 'A' });
    const meal = await request(app)
      .post('/api/v1/meals')
      .set(auth)
      .send({ eaten_at: '2026-12-10T19:00', meal_type: 'dinner', recipe_id: rec.body.id, description: 'Soupe', input_detail: 'weighed' });
    expect(meal.status).toBe(201);
    expect(meal.body.confidence).toBe('A');
    expect(meal.body.servings_eaten).toBe(1);

    const upd = await request(app).patch(`/api/v1/meals/${meal.body.id}`).set(auth).send({ servings_eaten: 2 });
    expect(upd.body.nutrients.energy_kcal).toEqual(r(360, 440, 400));

    const moved = await request(app).patch(`/api/v1/meals/${meal.body.id}`).set(auth).send({ eaten_at: '2026-12-10T23:30:00Z' });
    expect(moved.body.day).toBe('2026-12-11');

    for (let h = 7; h < 12; h++) {
      await request(app)
        .post('/api/v1/meals')
        .set(auth)
        .send({ eaten_at: `2026-12-12T${String(h).padStart(2, '0')}:00`, meal_type: 'snack', description: `s${h}`, input_detail: 'photo_only', nutrients: {}, confidence: 'C' });
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: request.Response = await request(app)
        .get('/api/v1/meals')
        .query({ day: '2026-12-12', limit: 2, ...(cursor ? { cursor } : {}) })
        .set(auth);
      expect(page.status).toBe(200);
      seen.push(...page.body.items.map((m: { description: string }) => m.description));
      cursor = page.body.next_cursor;
    } while (cursor);
    expect(seen).toEqual(['s7', 's8', 's9', 's10', 's11']);
  });
});

describe('API : upserts par date', () => {
  it('PUT /factors est partiel : champ absent conservé, null explicite vidé', async () => {
    const a = await request(app).put('/api/v1/factors/2026-12-10').set(auth).send({ stress_evening: 2, steps: 8000, screens_late: true });
    expect(a.status).toBe(200);
    expect(a.body.created).toBe(true);
    const b = await request(app).put('/api/v1/factors/2026-12-10').set(auth).send({ steps: null, mood_evening: 3 });
    expect(b.body.created).toBe(false);
    expect(b.body.stress_evening).toBe(2);
    expect(b.body.screens_late).toBe(true);
    expect(b.body.steps).toBeNull();
    expect(b.body.mood_evening).toBe(3);
    const [{ n }] = (await query<{ n: number }>('SELECT count(*)::int AS n FROM daily_factors')) as [{ n: number }];
    expect(n).toBe(1);
  });

  it('PUT /nights : partiel, idempotent, contrôle de cohérence des heures', async () => {
    const first = await request(app).put('/api/v1/nights/2026-12-11').set(auth).send({ readiness_score: 65 });
    expect(first.body.created).toBe(true);
    const second = await request(app).put('/api/v1/nights/2026-12-11').set(auth).send({ hrv_ms: 41, bedtime: '2026-12-10T23:00', wake_time: '2026-12-11T07:00' });
    expect(second.body.readiness_score).toBe(65);
    expect(second.body.hrv_ms).toBe(41);
    expect(second.body.bedtime).toBe('2026-12-10T23:00:00+01:00');

    const wrongWake = await request(app).put('/api/v1/nights/2026-12-11').set(auth).send({ wake_time: '2026-12-12T07:00' });
    expect(wrongWake.status).toBe(422);
    expect(wrongWake.body.errors[0].field).toBe('wake_time');

    const list = await request(app).get('/api/v1/nights').query({ from: '2026-12-01', to: '2026-12-31' }).set(auth);
    expect(list.body.items).toHaveLength(1);
  });

  it('PUT /bipap upsert', async () => {
    const a = await request(app).put('/api/v1/bipap/2026-12-11').set(auth).send({ ahi: 2.4, usage_min: 410, events: { hypopnea: 6 } });
    expect(a.status).toBe(200);
    expect(a.body.events).toEqual({ hypopnea: 6 });
    const b = await request(app).put('/api/v1/bipap/2026-12-11').set(auth).send({ leak_p95: 18 });
    expect(b.body.ahi).toBe(2.4);
  });

  it('workouts : création, conflit de doublon exact, modification, suppression', async () => {
    const w = await request(app).post('/api/v1/workouts').set(auth).send({ started_at: '2026-12-10T18:00', type: 'vélo', duration_min: 60, intensity: 'high' });
    expect(w.status).toBe(201);
    expect(w.body.day).toBe('2026-12-10');
    const dup = await request(app).post('/api/v1/workouts').set(auth).send({ started_at: '2026-12-10T18:00', type: 'vélo', duration_min: 60, intensity: 'high' });
    expect(dup.status).toBe(409);
    const p = await request(app).patch(`/api/v1/workouts/${w.body.id}`).set(auth).send({ duration_min: 45 });
    expect(p.body.duration_min).toBe(45);
    expect((await request(app).delete(`/api/v1/workouts/${w.body.id}`).set(auth)).status).toBe(200);
    const list = await request(app).get('/api/v1/workouts').query({ from: '2026-12-10', to: '2026-12-10' }).set(auth);
    expect(list.body.items).toHaveLength(0);
    // Ressaisie après suppression à la même heure : la séance est réactivée, pas de 409.
    const again = await request(app).post('/api/v1/workouts').set(auth).send({ started_at: '2026-12-10T18:00', type: 'course', duration_min: 30, intensity: 'low' });
    expect(again.status).toBe(201);
    expect(again.body.type).toBe('course');
    const list2 = await request(app).get('/api/v1/workouts').query({ from: '2026-12-10', to: '2026-12-10' }).set(auth);
    expect(list2.body.items).toHaveLength(1);
  });

  it('chaque écriture est journalisée (qui, quand, quelle route, payload)', async () => {
    await request(app).put('/api/v1/factors/2026-12-10').set(auth).send({ stress_evening: 1 });
    const rows = await query<{ actor: string; channel: string; action: string; payload: unknown; at: string }>('SELECT * FROM audit_log');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.actor).toMatch(/^api:[0-9a-f]{8}$/);
    expect(rows[0]!.action).toBe('PUT /factors/:day');
    expect(rows[0]!.payload).toEqual({ stress_evening: 1 });
    expect(rows[0]!.at).toBeTruthy();
  });
});

describe('API : OpenAPI', () => {
  it('sert la spécification (authentifiée)', async () => {
    const res = await request(app).get('/api/v1/openapi.json').set(auth);
    expect(res.status).toBe(200);
    expect(res.body.openapi).toBe('3.1.0');
    expect(res.body.paths['/nights/{wake_date}'].put).toBeDefined();
  });
});
