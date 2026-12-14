/**
 * Données de démonstration : une semaine fictive (7 jours à partir de --from, défaut 2026-11-30).
 * Chaque ligne est marquée "[démo]" (ou le tag "demo" pour les recettes) : `purge --demo` les retire.
 * Usage : node dist/scripts/seed-demo.js [--from YYYY-MM-DD]
 *         (en dev : npx tsx scripts/seed-demo.ts)
 */
import { scriptCtx } from '../src/audit.js';
import { closePool, initPool, query } from '../src/db.js';
import { upsertBipap, upsertFactors, upsertNight } from '../src/services/daily.js';
import { createMeal } from '../src/services/meals.js';
import { createRecipe } from '../src/services/recipes.js';
import { createWorkout } from '../src/services/workouts.js';
import { addDays, setTimezone } from '../src/time.js';

const DEMO = '[démo]';
const r = (min: number, max: number, best: number) => ({ min, max, best });

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

export async function seedDemo(from = '2026-11-30'): Promise<void> {
  const ctx = scriptCtx('seed-demo');
  const existing = await query("SELECT 1 FROM recipes WHERE 'demo' = ANY(tags) AND deleted_at IS NULL LIMIT 1");
  if (existing.length) {
    throw new Error('Des données de démonstration existent déjà : lancer d\'abord purge --demo.');
  }

  const dahl = await createRecipe(ctx, {
    name: 'Dahl de lentilles corail (démo)',
    aliases: ['dal démo'],
    servings: 4,
    serving_weight_g: 350,
    ingredients: [
      { name: 'lentilles corail', weight_g: 250 },
      { name: 'lait de coco', quantity: 400, unit: 'ml' },
      { name: 'oignon', quantity: 1, unit: 'pièce' },
    ],
    nutrients_per_serving: {
      energy_kcal: r(410, 450, 430), protein_g: r(16, 18, 17), carbs_g: r(40, 46, 43), fiber_g: r(8, 10, 9),
      fat_g: r(18, 22, 20), magnesium_mg: r(75, 90, 82), tryptophan_mg: r(160, 200, 180), glycemic_load: r(10, 14, 12),
    },
    confidence: 'A',
    tags: ['vegan', 'mijoté', 'demo'],
    notes: DEMO,
  });
  const porridge = await createRecipe(ctx, {
    name: 'Porridge avoine banane (démo)',
    servings: 1,
    nutrients_per_serving: {
      energy_kcal: r(380, 430, 400), protein_g: r(11, 14, 12), carbs_g: r(62, 70, 66), sugars_g: r(16, 20, 18),
      fiber_g: r(7, 9, 8), magnesium_mg: r(90, 110, 100),
    },
    confidence: 'B',
    tags: ['petit-déjeuner', 'demo'],
    notes: DEMO,
  });

  const scores = [74, 62, 81, 55, 77, 69, 83];
  for (let i = 0; i < 7; i++) {
    const day = addDays(from, i);
    const wake = addDays(day, 1);
    await createMeal(ctx, {
      eaten_at: `${day}T07:45`, meal_type: 'breakfast', recipe_id: porridge.id, servings_eaten: 1,
      description: `${DEMO} Porridge`, input_detail: 'recipe',
    });
    await createMeal(ctx, {
      eaten_at: `${day}T12:30`, meal_type: 'lunch', description: `${DEMO} Sandwich crudités (photo)`, input_detail: 'photo_only',
      nutrients: { energy_kcal: r(450, 700, 560), protein_g: r(15, 28, 21), carbs_g: r(50, 80, 64), sodium_mg: r(700, 1400, 1000) },
      confidence: 'C',
    });
    if (i % 2 === 0) {
      await createMeal(ctx, {
        eaten_at: `${day}T16:00`, meal_type: 'snack', description: `${DEMO} Café et carré de chocolat`, input_detail: 'photo_plus_notes',
        nutrients: { energy_kcal: r(60, 90, 75), caffeine_mg: r(70, 110, 90), magnesium_mg: r(10, 20, 15) },
        confidence: 'B',
      });
    }
    await createMeal(ctx, {
      eaten_at: `${day}T${i === 3 ? '21:45' : '19:15'}`, meal_type: 'dinner', recipe_id: dahl.id, servings_eaten: i === 3 ? 2 : 1.25,
      description: `${DEMO} Dahl`, input_detail: 'recipe',
    });
    await upsertFactors(ctx, day, {
      caffeine_total_mg: i % 2 === 0 ? 180 : 90,
      last_caffeine_at: i % 2 === 0 ? `${day}T16:00` : `${day}T10:00`,
      nasal_congestion_evening: i % 3,
      stress_evening: i === 3 ? 3 : 1,
      mood_evening: 2,
      screens_late: i % 2 === 1,
      bedroom_temp_c: 18.5,
      daylight_min: 30 + i * 10,
      steps: 6000 + i * 700,
      intakes: [{ name: 'magnésium bisglycinate', dose: '300 mg', taken_at: `${day}T21:30` }],
      notes: DEMO,
    });
    if (i % 3 === 0) {
      await createWorkout(ctx, {
        started_at: `${day}T18:00`, type: i === 3 ? 'fractionné' : 'course', duration_min: 40,
        intensity: i === 3 ? 'high' : 'moderate', avg_hr: 142, notes: DEMO,
      });
    }
    await upsertNight(ctx, wake, {
      bedtime: `${day}T${i === 3 ? '23:55' : '23:05'}`,
      wake_time: `${wake}T07:05`,
      sleep_duration_min: i === 3 ? 380 : 440,
      readiness_score: scores[i]!,
      sleep_score: scores[i]! + 3,
      deep_min: 70 - (i % 3) * 8, rem_min: 90, light_min: 230, awake_min: 40,
      resting_hr: 54 + (i === 3 ? 4 : 0), hrv_ms: i === 3 ? 28 : 41, spo2_avg: 95.5,
      external_awakenings: i === 5 ? 2 : 0,
      time_in_bed_min: i === 3 ? 430 : 480, respiratory_rate: 14.2,
      hrv_entropy: i === 3 ? 2.75 : 2.45, awake_count: i === 3 ? 7 : 4, full_awakenings: i === 3 ? 2 : 1,
      notes: DEMO,
      source: 'manual',
    });
    await upsertBipap(ctx, wake, {
      usage_min: 400 + i * 5, ahi: i === 3 ? 6.2 : 1.8, leak_avg: 7, leak_p95: 22, pressure_avg: 9.6,
      events: { obstructive: i === 3 ? 12 : 3, hypopnea: 5 }, notes: DEMO, source: 'manual',
    });
  }
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('seed-demo.js') || process.argv[1]?.endsWith('seed-demo.ts')) {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL manquant');
    process.exit(1);
  }
  setTimezone(process.env.APP_TIMEZONE ?? 'Europe/Amsterdam');
  initPool(url);
  const from = arg('from') ?? '2026-11-30';
  try {
    await seedDemo(from);
    console.log(`Semaine de démonstration créée : ${from} -> ${addDays(from, 6)} (nuits jusqu'au ${addDays(from, 7)})`);
  } catch (err) {
    console.error((err as Error).message);
    process.exitCode = 1;
  } finally {
    await closePool();
  }
}
