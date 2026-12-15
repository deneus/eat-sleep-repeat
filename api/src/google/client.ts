/**
 * Client minimal de l'API Google Health v4 : renouvellement du jeton d'accès, lecture paginée.
 * Écrit ici plutôt qu'emprunté au paquet non officiel google-health-mcp-unofficial : quatre
 * requêtes HTTP ne justifient pas une dépendance de plus dans la chaîne d'approvisionnement.
 */
import { createHash, randomBytes } from 'node:crypto';
import { addDays } from '../time.js';
import { GOOGLE_SCOPES, type GoogleSettings } from './settings.js';
import { buildFilter, GOOGLE_TYPES, type GooglePoints, type GoogleType } from './mapping.js';

/** Google refuse le jeton de renouvellement (révoqué, expiré) : il faut réautoriser. */
export class GoogleReauthRequired extends Error {
  constructor(detail: string) {
    super(`Autorisation Google à renouveler : ${detail}`);
    this.name = 'GoogleReauthRequired';
  }
}

export class GoogleApiError extends Error {
  constructor(
    public readonly status: number,
    detail: string,
  ) {
    super(`Google Health API HTTP ${status} : ${detail}`);
    this.name = 'GoogleApiError';
  }
}

export interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
}

const MAX_PAGES = 20;
const PAGE_SIZE = 100;
const TIMEOUT_MS = 30_000;
const WEARABLES = 'users/me/dataSourceFamilies/google-wearables';

/** Message d'erreur sans jeton ni corps complet (jamais de secret dans les journaux). */
function safeDetail(body: unknown, fallback: string): string {
  if (body && typeof body === 'object') {
    const b = body as Record<string, unknown>;
    const err = b.error;
    if (typeof err === 'string') return typeof b.error_description === 'string' ? `${err} (${b.error_description})` : err;
    if (err && typeof err === 'object') {
      const e = err as Record<string, unknown>;
      return [e.status, e.message].filter((x) => typeof x === 'string').join(' : ').slice(0, 300) || fallback;
    }
  }
  return fallback;
}

async function fetchJson(url: string, init: RequestInit): Promise<{ status: number; body: unknown }> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
      const text = await res.text();
      let body: unknown = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = null;
      }
      // Erreurs passagères : on réessaie avec un délai croissant.
      if ((res.status === 429 || res.status >= 500) && attempt < 2) {
        await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
        continue;
      }
      return { status: res.status, body };
    } catch (err) {
      lastErr = err;
      if (attempt < 2) await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
    }
  }
  throw new GoogleApiError(0, `réseau : ${(lastErr as Error)?.message ?? 'inconnu'}`);
}

async function tokenRequest(s: GoogleSettings, params: Record<string, string>): Promise<TokenResponse> {
  const { status, body } = await fetchJson(s.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({ client_id: s.clientId, client_secret: s.clientSecret, ...params }).toString(),
  });
  const b = (body ?? {}) as Record<string, unknown>;
  if (status === 400 || status === 401) {
    const detail = safeDetail(body, `HTTP ${status}`);
    // Jeton de renouvellement refusé (révoqué, expiré) : seule une nouvelle autorisation répare.
    if (b.error === 'invalid_grant') throw new GoogleReauthRequired(detail);
    // Client refusé : identifiant ou secret faux, à corriger dans .env, pas une réautorisation.
    if (b.error === 'invalid_client' || b.error === 'unauthorized_client') {
      throw new GoogleApiError(status, `${detail} : vérifier GOOGLE_CLIENT_ID et GOOGLE_CLIENT_SECRET`);
    }
    throw new GoogleApiError(status, detail);
  }
  if (status !== 200 || typeof b.access_token !== 'string') throw new GoogleApiError(status, safeDetail(body, 'réponse de jeton invalide'));
  return {
    access_token: b.access_token,
    ...(typeof b.refresh_token === 'string' && { refresh_token: b.refresh_token }),
    ...(typeof b.expires_in === 'number' && { expires_in: b.expires_in }),
    ...(typeof b.scope === 'string' && { scope: b.scope }),
  };
}

export function refreshAccessToken(s: GoogleSettings, refreshToken: string): Promise<TokenResponse> {
  return tokenRequest(s, { grant_type: 'refresh_token', refresh_token: refreshToken });
}

export function exchangeCode(s: GoogleSettings, code: string, codeVerifier: string): Promise<TokenResponse> {
  return tokenRequest(s, { grant_type: 'authorization_code', code, code_verifier: codeVerifier, redirect_uri: s.redirectUri });
}

/** URL d'autorisation (PKCE S256, accès hors ligne pour obtenir un jeton de renouvellement). */
export function authorizationUrl(s: GoogleSettings): { url: string; state: string; codeVerifier: string } {
  const codeVerifier = randomBytes(48).toString('base64url');
  const state = randomBytes(24).toString('base64url');
  const challenge = createHash('sha256').update(codeVerifier).digest('base64url');
  const url = new URL(s.authUrl);
  url.search = new URLSearchParams({
    client_id: s.clientId,
    redirect_uri: s.redirectUri,
    response_type: 'code',
    scope: GOOGLE_SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'false',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  }).toString();
  return { url: url.toString(), state, codeVerifier };
}

/** Lit tous les points d'un type sur une fenêtre de dates de réveil [from, toExclusive). */
export async function fetchPoints(
  s: GoogleSettings,
  accessToken: string,
  type: GoogleType,
  from: string,
  toExclusive: string,
): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = new URL(`${s.apiBaseUrl}/v4/users/me/dataTypes/${type}/dataPoints:reconcile`);
    url.searchParams.set('pageSize', String(PAGE_SIZE));
    url.searchParams.set('filter', buildFilter(type, from, toExclusive));
    url.searchParams.set('dataSourceFamily', WEARABLES);
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    const { status, body } = await fetchJson(url.toString(), {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
    });
    // 401 : jeton d'accès refusé ; l'appelant renouvelle une fois puis réessaie.
    if (status !== 200) throw new GoogleApiError(status, `${type} : ${safeDetail(body, 'réponse inattendue')}`);
    const b = (body ?? {}) as Record<string, unknown>;
    out.push(...envelopePoints(b, type));
    pageToken = typeof b.nextPageToken === 'string' && b.nextPageToken ? b.nextPageToken : undefined;
    if (!pageToken) break;
  }
  return out;
}

/** Google refuse plus de 14 jours par requête dailyRollUp pour total-calories. */
const CALORIES_MAX_DAYS = 14;

/** Total quotidien de calories dépensées, jours civils [from, toExclusive). */
export async function fetchDailyCalories(s: GoogleSettings, accessToken: string, from: string, toExclusive: string): Promise<Record<string, unknown>[]> {
  const civil = (day: string) => {
    const [year, month, d] = day.split('-').map(Number);
    return { date: { year, month, day: d } };
  };
  const out: Record<string, unknown>[] = [];
  for (let start = from; start < toExclusive; start = addDays(start, CALORIES_MAX_DAYS)) {
    const limit = addDays(start, CALORIES_MAX_DAYS);
    const end = limit < toExclusive ? limit : toExclusive;
    const { status, body } = await fetchJson(`${s.apiBaseUrl}/v4/users/me/dataTypes/total-calories/dataPoints:dailyRollUp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ range: { start: civil(start), end: civil(end) }, windowSizeDays: 1, pageSize: CALORIES_MAX_DAYS, dataSourceFamily: WEARABLES }),
    });
    if (status !== 200) throw new GoogleApiError(status, `total-calories : ${safeDetail(body, 'réponse inattendue')}`);
    out.push(...envelopePoints((body ?? {}) as Record<string, unknown>, 'total-calories'));
  }
  return out;
}

const ENVELOPE_KEYS = ['dataPoints', 'rollupDataPoints', 'records'] as const;

/**
 * Points d'une page. Une page vide peut arriver sans aucune clé (JSON issu de protobuf : les listes
 * vides sont omises). Une liste sous une clé inconnue, en revanche, est une forme de réponse que ce
 * client ne sait pas lire : erreur plutôt que "zéro nuit" silencieux.
 */
export function envelopePoints(b: Record<string, unknown>, type: string): Record<string, unknown>[] {
  for (const key of ENVELOPE_KEYS) {
    if (Array.isArray(b[key])) return (b[key] as unknown[]).filter((x): x is Record<string, unknown> => x !== null && typeof x === 'object');
  }
  const unknown = Object.keys(b).filter((k) => Array.isArray(b[k]));
  if (unknown.length) throw new GoogleApiError(200, `${type} : forme de réponse inconnue (listes : ${unknown.join(', ')})`);
  return [];
}

export async function fetchAll(s: GoogleSettings, accessToken: string, from: string, toExclusive: string): Promise<GooglePoints> {
  const points: GooglePoints = {};
  for (const type of Object.keys(GOOGLE_TYPES) as GoogleType[]) {
    points[type] = await fetchPoints(s, accessToken, type, from, toExclusive);
  }
  return points;
}
