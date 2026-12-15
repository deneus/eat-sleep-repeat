/**
 * Synchronisation Google Health -> nuits : relit les N dernières nuits à chaque passage
 * (rattrapage : un passage manqué est repris au suivant ; l'écriture est un upsert partiel idempotent).
 */
import { z } from 'zod';
import type { Ctx } from '../audit.js';
import { query } from '../db.js';
import { AppError } from '../errors.js';
import { upsertNight } from '../services/daily.js';
import { addDays, today } from '../time.js';
import { GoogleApiError, GoogleReauthRequired, fetchAll, fetchDailyCalories, refreshAccessToken, type TokenResponse } from './client.js';
import { decryptSecret, encryptSecret } from './crypto.js';
import { toDailyCalories, toNightPatches, type GoogleNightPatch } from './mapping.js';
import { ACTIVITY_SCOPE, getGoogleSettings, type GoogleSettings } from './settings.js';

interface AuthRow {
  refresh_token_enc: string | null;
  access_token_enc: string | null;
  access_expires_at: string | null;
  scope: string | null;
  status: 'ok' | 'reauth_required' | 'error';
  last_error: string | null;
  authorized_at: string | null;
  last_sync_at: string | null;
  last_sync_ok_at: string | null;
  last_sync_nights: number | null;
}

export const REAUTH_HELP =
  "Relancer l'autorisation sur le serveur : docker compose exec app node dist/scripts/google-auth.js (voir README, Import Google Health).";

async function loadAuth(): Promise<AuthRow | undefined> {
  const [row] = await query<AuthRow & Record<string, unknown>>('SELECT * FROM google_auth WHERE id = 1');
  return row;
}

/** Les autorisations accordées avant l'ajout des calories ne couvrent pas l'activité. */
const hasActivityScope = (scope: string | null) => scope !== null && scope.split(/\s+/).includes(ACTIVITY_SCOPE);

/** État de l'import, sans aucun jeton. */
export async function getGoogleStatus() {
  const s = getGoogleSettings();
  const row = s ? await loadAuth() : undefined;
  const authorized = Boolean(row?.refresh_token_enc);
  const calories = authorized ? hasActivityScope(row!.scope) : false;
  const [energy] = s ? await query<{ day: string | null }>('SELECT max(day) AS day FROM daily_energy') : [];
  return {
    configured: Boolean(s),
    authorized,
    status: !s ? 'not_configured' : !authorized ? 'not_authorized' : row!.status,
    last_error: row?.last_error ?? null,
    authorized_at: row?.authorized_at ?? null,
    last_sync_at: row?.last_sync_at ?? null,
    last_sync_ok_at: row?.last_sync_ok_at ?? null,
    last_sync_nights: row?.last_sync_nights ?? null,
    sync_days: s?.syncDays ?? null,
    auto_sync_every_min: s?.syncIntervalMin || null,
    calories_authorized: calories,
    calories_last_day: energy?.day ?? null,
    ...(row?.status === 'reauth_required' || (s && !calories) ? { action: REAUTH_HELP } : {}),
  };
}

/** Enregistre une autorisation fraîche (script google-auth). */
export async function storeAuthorization(tokens: TokenResponse): Promise<void> {
  const s = requireSettings();
  if (!tokens.refresh_token) {
    throw new AppError(502, 'Autorisation incomplète', "Google n'a pas renvoyé de jeton de renouvellement : relancer l'autorisation (prompt=consent).");
  }
  await query(
    `INSERT INTO google_auth (id, refresh_token_enc, access_token_enc, access_expires_at, scope, status, last_error, authorized_at)
     VALUES (1, $1, $2, now() + make_interval(secs => $3), $4, 'ok', NULL, now())
     ON CONFLICT (id) DO UPDATE SET refresh_token_enc = EXCLUDED.refresh_token_enc, access_token_enc = EXCLUDED.access_token_enc,
       access_expires_at = EXCLUDED.access_expires_at, scope = EXCLUDED.scope, status = 'ok', last_error = NULL,
       authorized_at = now()`,
    [encryptSecret(tokens.refresh_token, s.tokenKey), encryptSecret(tokens.access_token, s.tokenKey), tokens.expires_in ?? 0, tokens.scope ?? null],
  );
}

function requireSettings(): GoogleSettings {
  const s = getGoogleSettings();
  if (!s) {
    throw new AppError(503, 'Import Google Health non configuré', 'Renseigner GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET et GOOGLE_TOKEN_KEY (voir README).');
  }
  return s;
}

/** Jeton d'accès valide encore au moins 5 minutes, renouvelé si besoin (rotation du jeton de renouvellement gérée). */
async function accessToken(s: GoogleSettings, row: AuthRow, force = false): Promise<string> {
  const expires = row.access_expires_at ? Date.parse(row.access_expires_at) : 0;
  if (!force && row.access_token_enc && expires - Date.now() > 5 * 60_000) return decryptSecret(row.access_token_enc, s.tokenKey);
  const refreshed = await refreshAccessToken(s, decryptSecret(row.refresh_token_enc!, s.tokenKey));
  await query(
    `UPDATE google_auth SET access_token_enc = $1, access_expires_at = now() + make_interval(secs => $2),
       refresh_token_enc = COALESCE($3, refresh_token_enc), scope = COALESCE($4, scope) WHERE id = 1`,
    [
      encryptSecret(refreshed.access_token, s.tokenKey),
      refreshed.expires_in ?? 3600,
      refreshed.refresh_token ? encryptSecret(refreshed.refresh_token, s.tokenKey) : null,
      refreshed.scope ?? null,
    ],
  );
  return refreshed.access_token;
}

export const GoogleSyncInput = z.strictObject({
  days: z.coerce.number().int().min(1).max(90).optional().describe('Nuits relues, en remontant depuis aujourd\'hui (défaut GOOGLE_SYNC_DAYS, 10)'),
});

export interface SyncResult {
  from: string;
  to: string;
  /** Nuits où au moins un champ a changé. */
  nights_written: number;
  /** Nuits relues mais identiques : aucune écriture (l'horodatage et la provenance de la ligne restent). */
  nights_unchanged: number;
  wake_dates: string[];
  errors: { wake_date: string; error: string }[];
  /** Calories dépensées. Un échec ici n'empêche jamais l'import des nuits. */
  calories: { status: 'ok' | 'not_authorized' | 'error'; days: number; error?: string; action?: string };
}

/** Calories dépensées par jour ; toute erreur est rendue dans le résultat, jamais levée. */
async function syncCalories(s: GoogleSettings, from: string, toExclusive: string): Promise<SyncResult['calories']> {
  try {
    // Relu après le passage sur les nuits : jeton et autorisations à jour.
    const row = (await loadAuth())!;
    if (!hasActivityScope(row.scope)) return { status: 'not_authorized', days: 0, action: REAUTH_HELP };
    const days = toDailyCalories(await fetchDailyCalories(s, await accessToken(s, row), from, toExclusive));
    for (const [day, kcal] of days) {
      await query(
        `INSERT INTO daily_energy (day, burned_kcal, fetched_at) VALUES ($1, $2, now())
         ON CONFLICT (day) DO UPDATE SET burned_kcal = EXCLUDED.burned_kcal, fetched_at = EXCLUDED.fetched_at`,
        [day, kcal],
      );
    }
    return { status: 'ok', days: days.size };
  } catch (err) {
    return { status: 'error', days: 0, error: (err as Error).message.slice(0, 300) };
  }
}

let running: Promise<SyncResult> | null = null;

/** Un seul passage à la fois : un appel pendant un passage en cours attend son résultat. */
export function syncGoogleHealth(ctx: Ctx, input: unknown = {}): Promise<SyncResult> {
  if (running) return running;
  running = doSync(ctx, input).finally(() => {
    running = null;
  });
  return running;
}

async function doSync(ctx: Ctx, input: unknown): Promise<SyncResult> {
  const s = requireSettings();
  const { days } = GoogleSyncInput.parse(input ?? {});
  const row = await loadAuth();
  if (!row?.refresh_token_enc) {
    throw new AppError(409, 'Google Health non autorisé', REAUTH_HELP);
  }
  const to = today();
  const from = addDays(to, -((days ?? s.syncDays) - 1));
  await query('UPDATE google_auth SET last_sync_at = now() WHERE id = 1');
  try {
    let points;
    try {
      points = await fetchAll(s, await accessToken(s, row), from, addDays(to, 1));
    } catch (err) {
      // Jeton d'accès refusé (révoqué avant son expiration) : un renouvellement forcé, une seule fois.
      if (!(err instanceof GoogleApiError && err.status === 401)) throw err;
      points = await fetchAll(s, await accessToken(s, row, true), from, addDays(to, 1));
    }
    const patches = toNightPatches(points);
    const existing = new Map(
      (await query<Record<string, unknown>>('SELECT * FROM nights WHERE wake_date BETWEEN $1 AND $2 AND deleted_at IS NULL', [from, to])).map(
        (n) => [String(n.wake_date), n],
      ),
    );
    const result: SyncResult = { from, to, nights_written: 0, nights_unchanged: 0, wake_dates: [], errors: [], calories: { status: 'ok', days: 0 } };
    for (const [wake, patch] of [...patches].sort(([a], [b]) => a.localeCompare(b))) {
      if (wake < from || wake > to) continue;
      const changes = changedFields(patch, existing.get(wake));
      if (!changes) {
        result.nights_unchanged++;
        continue;
      }
      try {
        await upsertNight(ctx, wake, { ...changes, source: 'import_health' }, undefined, { timeSource: 'import' });
        result.nights_written++;
        result.wake_dates.push(wake);
      } catch (err) {
        result.errors.push({ wake_date: wake, error: (err as Error).message.slice(0, 300) });
      }
    }
    result.calories = await syncCalories(s, from, addDays(to, 1));
    await query(
      `UPDATE google_auth SET status = $1, last_error = $2, last_sync_ok_at = now(), last_sync_nights = $3 WHERE id = 1`,
      [result.errors.length ? 'error' : 'ok', result.errors.length ? `${result.errors.length} nuit(s) refusée(s)` : null, result.nights_written],
    );
    return result;
  } catch (err) {
    const reauth = err instanceof GoogleReauthRequired;
    await query('UPDATE google_auth SET status = $1, last_error = $2 WHERE id = 1', [
      reauth ? 'reauth_required' : 'error',
      (err as Error).message.slice(0, 500),
    ]);
    if (reauth) throw new AppError(409, 'Autorisation Google à renouveler', `${(err as Error).message}. ${REAUTH_HELP}`);
    if (err instanceof AppError) throw err;
    throw new AppError(502, 'Échec de la synchronisation Google Health', (err as Error).message.slice(0, 500));
  }
}

/** Champs du patch qui diffèrent de la nuit stockée (instants comparés comme instants) ; null si aucun. */
export function changedFields(patch: GoogleNightPatch, stored: Record<string, unknown> | undefined): GoogleNightPatch | null {
  if (!stored) return Object.keys(patch).length ? patch : null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(patch)) {
    const cur = stored[k];
    const same =
      k === 'bedtime' || k === 'wake_time'
        ? typeof cur === 'string' && Date.parse(cur) === Date.parse(String(v))
        : cur !== null && cur !== undefined && Number(cur) === Number(v);
    if (!same) out[k] = v;
  }
  return Object.keys(out).length ? (out as GoogleNightPatch) : null;
}

// ---------------------------------------------------------------------------
// Minuteur
// ---------------------------------------------------------------------------

const SCHEDULER_CTX: Ctx = { actor: 'google-sync', channel: 'script', action: 'google_sync' };

/** Démarre la synchronisation automatique ; renvoie de quoi l'arrêter. Inerte sans configuration. */
export function startGoogleScheduler(log: (fields: Record<string, unknown>) => void): () => void {
  const s = getGoogleSettings();
  if (!s || s.syncIntervalMin <= 0) return () => undefined;
  const tick = async () => {
    try {
      const row = await loadAuth();
      // Pas d'autorisation, ou autorisation refusée par Google : inutile d'insister, l'état le signale.
      if (!row?.refresh_token_enc || row.status === 'reauth_required') return;
      const r = await syncGoogleHealth(SCHEDULER_CTX);
      log({ msg: 'google sync', nights: r.nights_written, errors: r.errors.length, calories: r.calories.status, ...(r.calories.error ? { calories_err: r.calories.error } : {}) });
    } catch (err) {
      log({ msg: 'google sync failed', err: (err as Error).message.slice(0, 300) });
    }
  };
  const first = setTimeout(() => void tick(), 30_000);
  const every = setInterval(() => void tick(), s.syncIntervalMin * 60_000);
  first.unref();
  every.unref();
  return () => {
    clearTimeout(first);
    clearInterval(every);
  };
}
