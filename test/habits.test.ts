import type { Server } from 'node:http';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildDailyRows, type ExportRow } from '../src/services/analysis.js';
import { MCP_TOKEN, auth, listen, r, testApp } from './helpers.js';

let server: Server;
let base: string;
beforeAll(async () => {
  ({ server, url: base } = await listen());
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

async function connect() {
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${MCP_TOKEN}` } } }),
  );
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const res = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
  const text = res.content[0]?.text ?? '';
  let data: Record<string, any>;
  try {
    data = JSON.parse(text);
  } catch {
    data = { text };
  }
  return { isError: res.isError === true, text, data };
}

const byDay = (rows: ExportRow[]) => Object.fromEntries(rows.map((x) => [String(x.day), x]));

describe('repas habituels (recettes), écarts, goûters, médication, podcast', () => {
  it('un plat habituel nommé par Denis est retrouvé et ses nutriments viennent de la recette', async () => {
    const client = await connect();
    const bb = await call(client, 'save_recipe', {
      name: 'Banana bread',
      aliases: ['cake à la banane', 'pain banane'],
      description: '1 portion = 1 tranche de 2 cm',
      servings: 10,
      ingredients: [
        { name: 'bananes mûres', quantity: 3, unit: 'pièce', weight_g: 360 },
        { name: 'farine complète', weight_g: 200 },
        { name: 'noix', weight_g: 60 },
      ],
      nutrients_per_serving: { energy_kcal: r(185, 215, 200), sugars_g: r(10, 13, 11.5), magnesium_mg: r(25, 35, 30) },
      confidence: 'A',
      tags: ['maison'],
    });
    expect(bb.isError).toBe(false);

    // Denis dit "cake a la banane" (sans accent) : la recherche passe par les alias.
    const found = await call(client, 'search_recipes', { q: 'cake a la banane' });
    expect(found.data.items.map((x: { id: number }) => x.id)).toEqual([bb.data.id]);

    // Deux tranches au goûter : nutriments = recette x 2, sans réestimation.
    const snack = await call(client, 'log_meal', {
      eaten_at: '2026-12-12T16:00', meal_type: 'snack', recipe_id: bb.data.id, servings_eaten: 2,
      description: 'Goûter : 2 tranches de banana bread', input_detail: 'recipe',
    });
    expect(snack.isError).toBe(false);
    expect(snack.data.nutrients.energy_kcal).toEqual(r(370, 430, 400));
    expect(snack.data.confidence).toBe('B');
    expect(snack.data.deviation).toBe(false);

    // Écarts classés par Claude d'après la photo : deviation déduit des types.
    const resto = await call(client, 'log_meal', {
      eaten_at: '2026-12-12T20:00', meal_type: 'dinner', description: 'Restaurant italien, pâtes carbonara', input_detail: 'photo_only',
      nutrients: { energy_kcal: r(900, 1300, 1100) }, confidence: 'C', deviation_types: ['eating_out', 'rich', 'rich'],
    });
    expect(resto.data.deviation).toBe(true);
    expect(resto.data.deviation_types).toEqual(['eating_out', 'rich']);
    await call(client, 'log_meal', {
      eaten_at: '2026-12-12T21:30', meal_type: 'snack', description: 'Un verre de vin rouge', input_detail: 'photo_only',
      nutrients: { energy_kcal: r(80, 110, 90), alcohol_g: r(10, 15, 12) }, confidence: 'C', deviation_types: ['alcohol'],
    });
    const badType = await call(client, 'log_meal', {
      eaten_at: '2026-12-12T22:00', meal_type: 'snack', description: 'x', input_detail: 'photo_only',
      nutrients: { energy_kcal: r(1, 2, 1) }, confidence: 'C', deviation_types: ['chocolat'],
    });
    expect(badType.isError).toBe(true);
    expect(badType.text).toMatch(/deviation_types/);

    // Médication ajoutée en deux fois sans s'effacer, podcast pendant la marche.
    await call(client, 'log_daily_factors', {
      day: '2026-12-14', add_intakes: [{ name: 'Médicament X', kind: 'medication', dose: '1 comprimé', taken_at: '2026-12-14T08:00' }],
    });
    const f = await call(client, 'log_daily_factors', { day: '2026-12-14', walk_podcast: true, add_intakes: [{ name: 'Magnésium', kind: 'supplement' }] });
    expect(f.data.intakes.map((i: { name: string }) => i.name)).toEqual(['Médicament X', 'Magnésium']);
    expect(f.data.walk_podcast).toBe(true);
    await client.close();

    const rows = byDay(await buildDailyRows('2026-12-12', '2026-12-14', 'best'));
    expect(rows['2026-12-12']).toMatchObject({
      meals_count: 3, meals_from_recipe: 1, deviations_count: 2, deviation_kcal_best: 1190,
      deviations_eating_out: 1, deviations_rich: 1, deviations_alcohol: 1, deviations_sweet: 0,
      snacks_count: 2, snack_kcal_best: 490, walk_podcast: false, energy_kcal_best: 1590, alcohol_g_best: 12,
    });
    // Jour sans aucune saisie : podcast à false, pas null.
    expect(rows['2026-12-13']).toMatchObject({ meals_count: 0, walk_podcast: false });
    expect(rows['2026-12-14']).toMatchObject({ walk_podcast: true, intakes: 'Médicament X | Magnésium', medications: 'Médicament X' });
  });

  it('import CSV : walk_podcast accepte 1/0', async () => {
    const res = await request(testApp())
      .post('/api/v1/import/health?kind=factors')
      .set(auth)
      .set('Content-Type', 'text/csv')
      .send('day,walk_podcast,steps\n2026-12-01,1,8000\n2026-12-02,0,6000\n');
    expect(res.status).toBe(200);
    const rows = byDay(await buildDailyRows('2026-12-01', '2026-12-02', 'best'));
    expect(rows['2026-12-01']!.walk_podcast).toBe(true);
    expect(rows['2026-12-02']!.walk_podcast).toBe(false);
  });
});
