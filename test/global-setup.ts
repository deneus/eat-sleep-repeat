import pg from 'pg';
import { migrate } from '../src/migrate.js';

/** Repart d'un schéma vide puis applique les migrations. Refuse toute base qui ne finit pas par _test. */
export default async function setup() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL manquant pour les tests');
  const dbName = new URL(url).pathname.slice(1);
  if (!dbName.endsWith('_test')) {
    throw new Error(`Par sécurité, les tests ne tournent que sur une base *_test (reçu "${dbName}")`);
  }
  const pool = new pg.Pool({ connectionString: url, options: '-c TimeZone=UTC' });
  try {
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await migrate(pool);
  } finally {
    await pool.end();
  }
}
