import { buildApp } from './app.js';
import { googleSettingsFrom, loadConfig } from './config.js';
import { configureGoogle } from './google/settings.js';
import { startGoogleScheduler } from './google/sync.js';
import { closePool, initPool } from './db.js';
import { migrate } from './migrate.js';
import { setTimezone } from './time.js';

const config = loadConfig();
setTimezone(config.APP_TIMEZONE);
const pool = initPool(config.DATABASE_URL);

if (config.MIGRATE_ON_START) {
  await migrate(pool, (m) => console.log(JSON.stringify({ msg: m })));
}

configureGoogle(googleSettingsFrom(config));
const stopGoogle = startGoogleScheduler((f) => console.log(JSON.stringify({ time: new Date().toISOString(), ...f })));

const app = buildApp(config);
const server = app.listen(config.PORT, config.HOST, () => {
  console.log(JSON.stringify({ msg: 'listening', host: config.HOST, port: config.PORT, tz: config.APP_TIMEZONE }));
});

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  console.log(JSON.stringify({ msg: 'shutdown', signal }));
  stopGoogle();
  server.close();
  await closePool();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
