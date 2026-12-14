/**
 * Autorise eat-sleep-repeat à lire Google Health (une fois, puis à chaque révocation ou expiration).
 *
 *   docker compose exec app node dist/scripts/google-auth.js          autoriser
 *   docker compose exec app node dist/scripts/google-auth.js --status afficher l'état, sans jeton
 *
 * Déroulé : le script affiche une adresse Google ; l'ouvrir dans un navigateur, accepter ; Google
 * renvoie vers GOOGLE_REDIRECT_URI (http://127.0.0.1:8765/callback par défaut), où rien n'écoute :
 * la page est en erreur, c'est normal. Copier l'adresse complète de cette page et la coller ici.
 * Le code est à usage unique, lié à ce passage du script (state et PKCE vérifiés).
 */
import { createInterface } from 'node:readline/promises';
import { scriptCtx } from '../src/audit.js';
import { googleSettingsFrom, loadConfig } from '../src/config.js';
import { closePool, initPool } from '../src/db.js';
import { authorizationUrl, exchangeCode } from '../src/google/client.js';
import { configureGoogle } from '../src/google/settings.js';
import { getGoogleStatus, storeAuthorization, syncGoogleHealth } from '../src/google/sync.js';
import { setTimezone } from '../src/time.js';

/** Extrait le code d'une adresse de retour collée (ou d'un code seul), en vérifiant state. */
export function parseRedirect(pasted: string, expectedState: string): string {
  const text = pasted.trim();
  if (!text.includes('?') && !text.includes('code=')) return text;
  const url = new URL(text.startsWith('http') ? text : `http://x/?${text.replace(/^\?/, '')}`);
  const error = url.searchParams.get('error');
  if (error) throw new Error(`Google a refusé l'autorisation : ${error}`);
  if (url.searchParams.get('state') !== expectedState) throw new Error('state différent : adresse d\'une autre tentative, recommencer');
  const code = url.searchParams.get('code');
  if (!code) throw new Error('Aucun code dans l\'adresse collée');
  return code;
}

async function main() {
  const config = loadConfig();
  setTimezone(config.APP_TIMEZONE);
  initPool(config.DATABASE_URL);
  const settings = googleSettingsFrom(config);
  configureGoogle(settings);
  try {
    if (process.argv.includes('--status')) {
      console.log(JSON.stringify(await getGoogleStatus(), null, 2));
      return;
    }
    if (!settings) throw new Error('GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET et GOOGLE_TOKEN_KEY manquent dans .env');
    const { url, state, codeVerifier } = authorizationUrl(settings);
    console.log('\n1. Ouvrir cette adresse dans un navigateur connecté au compte Google de la montre :\n');
    console.log(url);
    console.log(`\n2. Accepter. Google redirige vers ${settings.redirectUri}... : la page est en erreur, c'est normal.`);
    console.log("3. Copier l'adresse complète de cette page et la coller ci-dessous.\n");
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const pasted = await rl.question('Adresse de retour : ');
    rl.close();
    const tokens = await exchangeCode(settings, parseRedirect(pasted, state), codeVerifier);
    await storeAuthorization(tokens);
    console.log('\nAutorisation enregistrée (jetons chiffrés en base). Première synchronisation...');
    const r = await syncGoogleHealth(scriptCtx('google-auth'));
    console.log(`${r.nights_written} nuit(s) importée(s) du ${r.from} au ${r.to}${r.errors.length ? `, ${r.errors.length} refusée(s)` : ''}.`);
  } finally {
    await closePool();
  }
}

if (process.argv[1]?.endsWith('google-auth.js') || process.argv[1]?.endsWith('google-auth.ts')) {
  main().catch((err) => {
    console.error(`Échec : ${(err as Error).message}`);
    process.exit(1);
  });
}
