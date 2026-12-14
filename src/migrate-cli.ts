import { closePool, initPool } from './db.js';
import { migrate } from './migrate.js';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL manquant');
  process.exit(1);
}
const pool = initPool(url);
try {
  const applied = await migrate(pool, (m) => console.log(m));
  console.log(applied.length ? `${applied.length} migration(s) appliquée(s)` : 'Base à jour');
} finally {
  await closePool();
}
