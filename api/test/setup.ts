import { afterAll, beforeAll, beforeEach } from 'vitest';
import { closePool, getPool, initPool } from '../src/db.js';
import { setTimezone } from '../src/time.js';

setTimezone('Europe/Amsterdam');

beforeAll(() => {
  initPool(process.env.DATABASE_URL!);
});

beforeEach(async () => {
  await getPool().query(
    'TRUNCATE activities, practices, recipes, meals, nights, bipap_nights, workouts, daily_factors, audit_log, google_auth, profile, daily_energy RESTART IDENTITY CASCADE',
  );
});

afterAll(async () => {
  await closePool();
});
