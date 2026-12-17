import type { Server } from 'node:http';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { query } from '../src/db.js';
import { MAX_GUIDANCE_CHARS, TOOL_NAMES } from '../src/mcp/server.js';
import { addDays } from '../src/time.js';
import { MCP_TOKEN, API_TOKEN, listen, r } from './helpers.js';

let server: Server;
let base: string;

beforeAll(async () => {
  ({ server, url: base } = await listen());
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

async function connect(token: string = MCP_TOKEN) {
  const client = new Client({ name: 'test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
}

type TextResult = { content: { type: string; text: string }[]; isError?: boolean };

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const res = (await client.callTool({ name, arguments: args })) as TextResult;
  const text = res.content[0]?.text ?? '';
  let data: Record<string, any>;
  try {
    data = JSON.parse(text) as Record<string, any>;
  } catch {
    // Erreur de validation produite par le SDK MCP avant l'appel de l'outil : texte "champ: message".
    data = { text };
  }
  return { isError: res.isError === true, text, data };
}

describe('MCP : authentification', () => {
  it('refuse une requête sans jeton (401)', async () => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toMatch(/^Bearer/);
  });

  it('refuse le jeton de l\'API REST sur /mcp', async () => {
    await expect(connect(API_TOKEN)).rejects.toThrow();
  });

  it('refuse un jeton invalide', async () => {
    await expect(connect('x'.repeat(40))).rejects.toThrow();
  });
});

describe('MCP : outils', () => {
  it('expose tous les outils avec titres et annotations correctes', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([...TOOL_NAMES].sort());
    for (const t of tools) {
      expect(t.title, t.name).toBeTruthy();
      expect(t.description, t.name).toBeTruthy();
      const a = t.annotations!;
      const isRead = t.name.startsWith('get_') || t.name.startsWith('list_') || t.name.startsWith('search_') || t.name === 'export_daily';
      expect(a.readOnlyHint, t.name).toBe(isRead);
      if (t.name.startsWith('delete_')) expect(a.destructiveHint, t.name).toBe(true);
      if (isRead) expect(a.destructiveHint, t.name).toBe(false);
    }
    await client.close();
  });

  it('garde les consignes et descriptions sous la limite de coupure des clients', async () => {
    const client = await connect();
    const instructions = client.getInstructions() ?? '';
    expect(instructions).toContain('eat-sleep-repeat');
    expect(instructions.length).toBeLessThanOrEqual(MAX_GUIDANCE_CHARS);
    const { tools } = await client.listTools();
    for (const t of tools) expect(t.description!.length, t.name).toBeLessThanOrEqual(MAX_GUIDANCE_CHARS);
    await client.close();
  });

  it("scénario d'acceptation : recette, trois repas, nuit, sport, facteurs, puis get_day", async () => {
    const client = await connect();

    const recipe = await call(client, 'save_recipe', {
      name: 'Dahl de lentilles corail',
      aliases: ['dal', 'dhal'],
      servings: 4,
      ingredients: [{ name: 'lentilles corail', weight_g: 250 }],
      nutrients_per_serving: { energy_kcal: r(380, 420, 400), protein_g: r(16, 19, 18), magnesium_mg: r(70, 90, 80) },
      confidence: 'A',
      tags: ['vegan'],
    });
    expect(recipe.isError).toBe(false);
    expect(recipe.data.id).toBe(1);

    const found = await call(client, 'search_recipes', { q: 'DAHL lentille' });
    expect(found.data.items.map((x: { id: number }) => x.id)).toEqual([1]);

    const breakfast = await call(client, 'log_meal', {
      eaten_at: '2026-12-10T08:00',
      meal_type: 'breakfast',
      description: 'Porridge avoine, banane',
      input_detail: 'photo_plus_notes',
      nutrients: { energy_kcal: r(350, 450, 400), caffeine_mg: r(0, 0, 0) },
      confidence: 'B',
    });
    expect(breakfast.data.id).toBeTypeOf('number');
    expect(breakfast.data.day).toBe('2026-12-10');

    await call(client, 'log_meal', {
      eaten_at: '2026-12-10T12:30',
      meal_type: 'lunch',
      description: 'Salade composée (photo)',
      input_detail: 'photo_only',
      nutrients: { energy_kcal: r(400, 700, 550) },
      confidence: 'C',
    });
    const dinner = await call(client, 'log_meal', {
      eaten_at: '2026-12-10T19:45',
      meal_type: 'dinner',
      recipe_id: 1,
      servings_eaten: 1.5,
      description: 'Dahl, une assiette et demie',
      input_detail: 'recipe',
    });
    expect(dinner.isError).toBe(false);
    expect(dinner.data.nutrients.energy_kcal).toEqual(r(570, 630, 600));
    expect(dinner.data.confidence).toBe('B');

    const night = await call(client, 'log_night', {
      wake_date: '2026-12-11',
      bedtime: '2026-12-10T23:10',
      wake_time: '2026-12-11T07:05',
      readiness_score: 74,
      hrv_ms: 38,
    });
    expect(night.isError).toBe(false);
    expect(night.data.wake_date).toBe('2026-12-11');

    const workout = await call(client, 'log_workout', {
      started_at: '2026-12-10T17:00',
      type: 'course',
      duration_min: 40,
      intensity: 'moderate',
    });
    expect(workout.data.id).toBeTypeOf('number');

    const factors = await call(client, 'log_daily_factors', {
      day: '2026-12-10',
      caffeine_total_mg: 160,
      last_caffeine_at: '2026-12-10T14:00',
      stress_evening: 1,
      intakes: [{ name: 'magnésium', dose: '300 mg', taken_at: '2026-12-10T21:00' }],
    });
    expect(factors.data.day).toBe('2026-12-10');

    const day = await call(client, 'get_day', { day: '2026-12-10' });
    expect(day.isError).toBe(false);
    expect(day.data.meals).toHaveLength(3);
    expect(day.data.totals.totals.energy_kcal).toEqual(r(1320, 1780, 1550));
    expect(day.data.workouts).toHaveLength(1);
    expect(day.data.factors.caffeine_total_mg).toBe(160);
    expect(day.data.night_after.readiness_score).toBe(74);
    expect(day.data.good_night).toBe(true);
    expect(day.data.derived.last_meal_to_bed_min).toBe(205);
    expect(day.data.moon.moon_illumination).toBeGreaterThanOrEqual(0);

    // Journal d'audit : qui (empreinte du jeton MCP), quel outil, payload.
    const audit = await query<{ actor: string; channel: string; action: string }>(
      "SELECT actor, channel, action FROM audit_log WHERE channel = 'mcp' ORDER BY id",
    );
    expect(audit.map((a) => a.action)).toEqual([
      'save_recipe', 'log_meal', 'log_meal', 'log_meal', 'log_night', 'log_workout', 'log_daily_factors',
    ]);
    expect(audit[0]!.actor).toMatch(/^mcp:[0-9a-f]{8}$/);
    await client.close();
  });

  it('renvoie des erreurs exploitables (champ fautif, valeur attendue)', async () => {
    const client = await connect();
    const res = await call(client, 'log_meal', {
      eaten_at: '2026-12-10T12:30',
      meal_type: 'lunch',
      description: 'Pizza',
      input_detail: 'photo_only',
      nutrients: { energy_kcal: r(800, 800, 800) },
      confidence: 'C',
    });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/nutrients\.energy_kcal/);
    expect(res.text).toMatch(/min < max/);

    const bad = await call(client, 'log_meal', {
      eaten_at: 'hier soir',
      meal_type: 'brunch',
      description: 'x',
      input_detail: 'photo_only',
      nutrients: { foo_mg: r(1, 2, 1) },
      confidence: 'C',
    });
    expect(bad.isError).toBe(true);
    expect(bad.text).toMatch(/eaten_at/);
    expect(bad.text).toMatch(/breakfast/);
    expect(bad.text).toMatch(/foo_mg/);

    const missing = await call(client, 'get_recipe', { id: 999 });
    expect(missing.isError).toBe(true);
    expect(missing.data.status).toBe(404);
    await client.close();
  });

  it('export_daily pagine au-delà de 60 jours', async () => {
    const client = await connect();
    const res = await call(client, 'export_daily', { from: '2026-01-01', to: '2026-12-31' });
    expect(res.isError).toBe(false);
    // Au plus 60 jours, moins si la réponse dépasserait la taille maximale ; jamais de trou entre deux pages.
    expect(res.data.rows.length).toBeGreaterThan(30);
    expect(res.data.rows.length).toBeLessThanOrEqual(60);
    expect(res.text.length).toBeLessThan(140_000);
    expect(res.data.rows.at(-1).day).toBe(res.data.to);
    expect(res.data.next_from).toBe(addDays(res.data.to, 1));
    expect(res.data.truncated_to_fit).toBe(res.data.rows.length < 60);

    // Avec les fourchettes complètes, 60 jours dépassent la taille maximale : la page est réduite.
    const big = await call(client, 'export_daily', { from: '2026-01-01', to: '2026-12-31', nutrients: 'range' });
    expect(big.isError).toBe(false);
    expect(big.text.length).toBeLessThan(140_000);
    expect(big.data.truncated_to_fit).toBe(true);
    expect(big.data.rows.length).toBeGreaterThan(10);
    expect(big.data.rows.length).toBeLessThan(60);
    expect(big.data.next_from).toBe(addDays(big.data.to, 1));
    const next = await call(client, 'export_daily', { from: big.data.next_from, to: '2026-12-31', nutrients: 'range' });
    expect(next.data.rows[0].day).toBe(big.data.next_from);

    const csv = await call(client, 'export_daily', { from: '2026-01-01', to: '2026-12-31', nutrients: 'range', format: 'csv' });
    expect(csv.isError).toBe(false);
    expect(csv.data.csv.trim().split('\n')).toHaveLength(61);
    await client.close();
  });
});
