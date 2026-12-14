import pg from 'pg';
import { pgTimestampToIso } from './time.js';

// Types renvoyés par PostgreSQL :
// - numeric / int8 en nombres JS (valeurs bornées par le schéma) ;
// - date en chaîne YYYY-MM-DD (jamais d'objet Date, qui décalerait selon le fuseau) ;
// - timestamptz en ISO 8601 dans le fuseau de référence.
pg.types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));
pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v)));
pg.types.setTypeParser(1082, (v) => v);
pg.types.setTypeParser(1184, (v) => (v === null ? null : pgTimestampToIso(v)));
pg.types.setTypeParser(1114, (v) => v);

export type DbClient = pg.PoolClient | pg.Pool;

let pool: pg.Pool | null = null;

export function initPool(connectionString: string): pg.Pool {
  pool = new pg.Pool({
    connectionString,
    max: 10,
    // Session en UTC : la conversion vers le fuseau local se fait côté application.
    options: '-c TimeZone=UTC',
  });
  pool.on('error', (err) => {
    console.error(JSON.stringify({ level: 'error', msg: 'pg pool error', err: err.message }));
  });
  return pool;
}

export function getPool(): pg.Pool {
  if (!pool) throw new Error('Pool PostgreSQL non initialisé');
  return pool;
}

export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
  }
}

export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function query<T extends pg.QueryResultRow = Record<string, unknown>>(
  sql: string,
  params: unknown[] = [],
  client: DbClient = getPool(),
): Promise<T[]> {
  const res = await client.query<T>(sql, params);
  return res.rows;
}

const IDENT = /^[a-z_][a-z0-9_]*$/;
/** Garde-fou : un identifiant SQL ne vient jamais de l'utilisateur, mais on vérifie quand même. */
export function ident(name: string): string {
  if (!IDENT.test(name)) throw new Error(`Identifiant SQL refusé : ${name}`);
  return `"${name}"`;
}
