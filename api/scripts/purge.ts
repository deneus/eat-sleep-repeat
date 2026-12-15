/**
 * Purge des données.
 *   --demo                       supprime uniquement les données de démonstration (marquées [démo] / tag demo)
 *   --all --yes-delete-everything  vide toutes les tables, journal d'audit compris (irréversible : faire une sauvegarde avant)
 * Usage : node dist/scripts/purge.js --demo
 */
import { closePool, initPool, tx } from '../src/db.js';

const DEMO = '[démo]%';

export async function purgeDemo(): Promise<Record<string, number>> {
  return tx(async (c) => {
    const out: Record<string, number> = {};
    const del = async (label: string, sql: string, params: unknown[] = [DEMO]) => {
      out[label] = (await c.query(sql, params)).rowCount ?? 0;
    };
    await del('meals', 'DELETE FROM meals WHERE description LIKE $1');
    // Repas non démo qui référenceraient une recette démo : on garde le repas, on retire le lien.
    await c.query("UPDATE meals SET recipe_id = NULL WHERE recipe_id IN (SELECT id FROM recipes WHERE 'demo' = ANY(tags))");
    await del('recipes', "DELETE FROM recipes WHERE 'demo' = ANY(tags)", []);
    await del('nights', 'DELETE FROM nights WHERE notes LIKE $1');
    await del('bipap_nights', 'DELETE FROM bipap_nights WHERE notes LIKE $1');
    await del('workouts', 'DELETE FROM workouts WHERE notes LIKE $1');
    await del('daily_factors', 'DELETE FROM daily_factors WHERE notes LIKE $1');
    await c.query(
      `INSERT INTO audit_log (actor, channel, action, entity, entity_id, payload) VALUES ('script', 'script', 'purge-demo', 'all', NULL, $1::jsonb)`,
      [JSON.stringify(out)],
    );
    return out;
  });
}

export async function purgeAll(): Promise<void> {
  await tx(async (c) => {
    await c.query('TRUNCATE activities, practices, recipes, meals, nights, bipap_nights, workouts, daily_factors, audit_log, google_auth, profile, daily_energy RESTART IDENTITY CASCADE');
  });
}

if (process.argv[1]?.endsWith('purge.js') || process.argv[1]?.endsWith('purge.ts')) {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL manquant');
    process.exit(1);
  }
  const args = new Set(process.argv.slice(2));
  initPool(url);
  try {
    if (args.has('--demo')) {
      console.log('Données de démonstration supprimées :', await purgeDemo());
    } else if (args.has('--all') && args.has('--yes-delete-everything')) {
      await purgeAll();
      console.log('Toutes les tables ont été vidées.');
    } else {
      console.error('Usage : purge --demo  |  purge --all --yes-delete-everything');
      process.exitCode = 2;
    }
  } finally {
    await closePool();
  }
}
