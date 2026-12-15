import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { scriptCtx } from '../src/audit.js';
import { query } from '../src/db.js';
import { decryptSecret, encryptSecret, parseTokenKey } from '../src/google/crypto.js';
import { countFullAwakenings, foldStages, toNightPatches } from '../src/google/mapping.js';
import { GOOGLE_SCOPES, configureGoogle, type GoogleSettings } from '../src/google/settings.js';
import { getGoogleStatus, storeAuthorization, syncGoogleHealth } from '../src/google/sync.js';
import { parseRedirect } from '../scripts/google-auth.js';
import { getMissingData } from '../src/services/analysis.js';
import { getNutrition } from '../src/services/nutrition.js';
import { upsertNight } from '../src/services/daily.js';
import { addDays, today } from '../src/time.js';
import { auth, testApp } from './helpers.js';
import { googleSettingsFrom, loadConfig } from '../src/config.js';
import { envelopePoints } from '../src/google/client.js';

const app = testApp();
const ctx = scriptCtx('test');
const KEY_HEX = 'a'.repeat(64);

// ---------------------------------------------------------------------------
// Données au format réel de l'API (noms de champs relevés sur des données stockées par
// Personal-GoogleHealth ; valeurs synthétiques). La nuit de référence est celle des tests
// de sleep_score@1 : 231 léger, 68 profond, 103 paradoxal, 4 éveils, entropie 2.5 -> 74.66.
// ---------------------------------------------------------------------------

const ymd = (day: string) => {
  const [year, month, d] = day.split('-').map(Number);
  return { year, month, day: d };
};

function sleepPoint(wake: string, opts: { nap?: boolean; updateTime?: string } = {}) {
  const bed = addDays(wake, -1);
  const stage = (type: string, start: string, end: string) => ({ startTime: start, endTime: end, type });
  return {
    updateTime: opts.updateTime ?? `${wake}T06:30:00Z`,
    sleep: {
      interval: { startTime: `${bed}T22:41:00Z`, endTime: `${wake}T06:19:00Z`, endUtcOffset: '3600s' },
      metadata: opts.nap ? { nap: true } : { mainSleep: true, stagesStatus: 'SUCCEEDED' },
      type: 'STAGES',
      summary: {
        minutesInSleepPeriod: '458',
        minutesAsleep: '402',
        minutesAwake: '56',
        // Le format réel répète les stades : maximum, jamais la somme.
        stagesSummary: [
          { type: 'LIGHT', minutes: '231', count: '6' },
          { type: 'DEEP', minutes: '68', count: '2' },
          { type: 'REM', minutes: '103', count: '4' },
          { type: 'AWAKE', minutes: '56', count: '4' },
          { type: 'LIGHT', minutes: '231', count: '6' },
          { type: 'AWAKE', minutes: '56', count: '4' },
        ],
      },
      stages: [
        stage('AWAKE', `${bed}T22:41:00Z`, `${bed}T22:52:00Z`), // 11 min : réveil complet
        stage('LIGHT', `${bed}T22:52:00Z`, `${wake}T01:17:00Z`),
        stage('AWAKE', `${wake}T01:17:00Z`, `${wake}T01:20:00Z`), // 3 min : bref
        stage('DEEP', `${wake}T01:20:00Z`, `${wake}T03:00:00Z`),
        stage('AWAKE', `${wake}T03:00:00Z`, `${wake}T03:08:00Z`), // 8 min : réveil complet
        stage('REM', `${wake}T03:08:00Z`, `${wake}T06:19:00Z`),
      ],
    },
  };
}

function dailyPoints(wake: string) {
  const date = ymd(wake);
  return {
    'daily-heart-rate-variability': [
      { updateTime: `${wake}T07:00:00Z`, dailyHeartRateVariability: { date, averageHeartRateVariabilityMilliseconds: 21.4, entropy: 2.5, nonRemHeartRateBeatsPerMinute: '61' } },
    ],
    'daily-resting-heart-rate': [{ dailyRestingHeartRate: { date, beatsPerMinute: '54', dailyRestingHeartRateMetadata: { calculationMethod: 'X' } } }],
    'daily-oxygen-saturation': [{ dailyOxygenSaturation: { date, averagePercentage: 95, lowerBoundPercentage: 92, upperBoundPercentage: 98.5 } }],
    'daily-respiratory-rate': [{ dailyRespiratoryRate: { date, breathsPerMinute: 14.62 } }],
    'daily-sleep-temperature-derivations': [{ dailySleepTemperatureDerivations: { date, nightlyTemperatureCelsius: 34.1, baselineTemperatureCelsius: 34.35 } }],
  } as Record<string, unknown[]>;
}

describe('conversion Google Health -> nuits', () => {
  it('replie le résumé des stades (chaînes, doublons) et compte les réveils complets', () => {
    const p = sleepPoint('2026-12-10');
    const fold = foldStages(p.sleep.summary)!;
    expect(fold.minutes).toEqual({ light: 231, deep: 68, rem: 103, awake: 56 });
    expect(fold.counts.awake).toBe(4);
    expect(countFullAwakenings(p.sleep.stages)).toBe(2);
    // L'autre forme (stageSummaries / stage, nombres).
    expect(foldStages({ stageSummaries: [{ stage: 'DEEP', minutes: 70, count: 3 }] })!.minutes).toEqual({ deep: 70 });
  });

  it('assemble une nuit complète par date de réveil, sans score ni sieste', () => {
    const wake = '2026-12-10';
    const nap = sleepPoint(wake, { nap: true });
    nap.sleep.interval = { startTime: `${wake}T13:00:00Z`, endTime: `${wake}T13:40:00Z`, endUtcOffset: '3600s' };
    const patches = toNightPatches({ sleep: [nap, sleepPoint(wake)], ...dailyPoints(wake) });
    expect([...patches.keys()]).toEqual([wake]);
    expect(patches.get(wake)).toEqual({
      bedtime: '2026-12-09T22:41:00Z',
      wake_time: '2026-12-10T06:19:00Z',
      time_in_bed_min: 458,
      light_min: 231,
      deep_min: 68,
      rem_min: 103,
      sleep_duration_min: 402,
      awake_min: 56,
      awake_count: 4,
      full_awakenings: 2,
      hrv_ms: 21.4,
      hrv_entropy: 2.5,
      resting_hr: 54,
      spo2_avg: 95,
      respiratory_rate: 14.6,
      skin_temp_delta: -0.25,
    });
    const patch = patches.get(wake)! as Record<string, unknown>;
    expect(patch.readiness_score).toBeUndefined();
    expect(patch.sleep_score).toBeUndefined();
    expect(patch.hr_sleep_avg).toBeUndefined();
  });

  it('une nuit "CLASSIC" (sans stades détaillés) ne donne ni stades ni éveils', () => {
    const p = sleepPoint('2026-12-10');
    p.sleep.summary.stagesSummary = [
      { type: 'ASLEEP', minutes: '400', count: '1' },
      { type: 'AWAKE', minutes: '30', count: '9' },
    ];
    const patch = toNightPatches({ sleep: [p] }).get('2026-12-10')!;
    expect(patch.light_min).toBeUndefined();
    expect(patch.awake_count).toBeUndefined();
    expect(patch.time_in_bed_min).toBe(458);
  });
});

describe('configuration', () => {
  const base = { DATABASE_URL: 'postgres://x', API_TOKENS: 'a'.repeat(40), MCP_TOKENS: 'b'.repeat(40) };
  it('variables Google vides (ce que passe Compose) : configuration valide, import inerte', () => {
    const c = loadConfig({ ...base, GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '', GOOGLE_TOKEN_KEY: '' });
    expect(googleSettingsFrom(c)).toBeNull();
  });
  it('variables Google incomplètes ou clé invalide : refus au démarrage', () => {
    expect(() => loadConfig({ ...base, GOOGLE_CLIENT_ID: 'id' })).toThrow(/toutes les trois/);
    expect(() => loadConfig({ ...base, GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 's', GOOGLE_TOKEN_KEY: 'court' })).toThrow(/32 octets/);
    const ok = loadConfig({ ...base, GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 's', GOOGLE_TOKEN_KEY: KEY_HEX });
    expect(googleSettingsFrom(ok)!.tokenKey).toHaveLength(32);
  });
  it('réponse Google : page vide sans clé acceptée, liste sous une clé inconnue refusée', () => {
    expect(envelopePoints({}, 'sleep')).toEqual([]);
    expect(envelopePoints({ dataPoints: [{ a: 1 }] }, 'sleep')).toEqual([{ a: 1 }]);
    expect(() => envelopePoints({ reconciledPoints: [{ a: 1 }] }, 'sleep')).toThrow(/forme de réponse inconnue/);
  });
});

describe('chiffrement des jetons', () => {
  it('aller-retour, et refus d\'un texte altéré ou d\'une mauvaise clé', () => {
    const key = parseTokenKey(KEY_HEX);
    const enc = encryptSecret('1//refresh-token', key);
    expect(enc).not.toContain('refresh');
    expect(decryptSecret(enc, key)).toBe('1//refresh-token');
    expect(() => decryptSecret(enc, parseTokenKey('b'.repeat(64)))).toThrow();
    expect(() => parseTokenKey('trop-court')).toThrow(/32 octets/);
  });

  it("l'adresse de retour collée doit porter le bon state", () => {
    expect(parseRedirect('http://127.0.0.1:8765/callback?state=abc&code=4/xyz&scope=s', 'abc')).toBe('4/xyz');
    expect(() => parseRedirect('http://127.0.0.1:8765/callback?state=autre&code=4/xyz', 'abc')).toThrow(/state/);
    expect(() => parseRedirect('http://127.0.0.1:8765/callback?error=access_denied&state=abc', 'abc')).toThrow(/refusé/);
  });
});

// ---------------------------------------------------------------------------
// Synchronisation de bout en bout contre un faux serveur Google local
// ---------------------------------------------------------------------------

interface Stub {
  server: Server;
  url: string;
  points: Record<string, unknown[]>;
  tokenCalls: URLSearchParams[];
  dataCalls: URL[];
  refreshError: string | null;
  scope: string;
  calories: Record<string, unknown>[] | null;
  calorieCalls: Record<string, any>[];
}

function startStub(): Promise<Stub> {
  const stub = { points: {}, tokenCalls: [], dataCalls: [], refreshError: null, scope: 'x', calories: null, calorieCalls: [] } as unknown as Stub;
  stub.server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const url = new URL(req.url!, 'http://stub');
      res.setHeader('Content-Type', 'application/json');
      if (url.pathname === '/token') {
        const params = new URLSearchParams(body);
        stub.tokenCalls.push(params);
        if (stub.refreshError) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: stub.refreshError, error_description: 'Bad Request' }));
          return;
        }
        res.end(JSON.stringify({ access_token: 'access-2', expires_in: 3599, refresh_token: 'refresh-rotated', scope: stub.scope }));
        return;
      }
      if (url.pathname === '/v4/users/me/dataTypes/total-calories/dataPoints:dailyRollUp' && req.method === 'POST') {
        stub.calorieCalls.push(JSON.parse(body));
        res.statusCode = stub.calories ? 200 : 403;
        res.end(JSON.stringify(stub.calories ? { rollupDataPoints: stub.calories } : { error: { status: 'PERMISSION_DENIED', message: 'scope' } }));
        return;
      }
      const m = url.pathname.match(/^\/v4\/users\/me\/dataTypes\/([a-z0-9-]+)\/dataPoints:reconcile$/);
      if (!m || req.headers.authorization !== 'Bearer access-2') {
        res.statusCode = m ? 401 : 404;
        res.end('{}');
        return;
      }
      stub.dataCalls.push(url);
      res.end(JSON.stringify({ dataPoints: stub.points[m[1]!] ?? [] }));
    });
  });
  return new Promise((resolve) =>
    stub.server.listen(0, '127.0.0.1', () => {
      stub.url = `http://127.0.0.1:${(stub.server.address() as AddressInfo).port}`;
      resolve(stub);
    }),
  );
}

function settingsFor(stub: Stub): GoogleSettings {
  return {
    clientId: 'client-id',
    clientSecret: 'client-secret',
    tokenKey: parseTokenKey(KEY_HEX),
    redirectUri: 'http://127.0.0.1:8765/callback',
    apiBaseUrl: stub.url,
    tokenUrl: `${stub.url}/token`,
    authUrl: `${stub.url}/auth`,
    syncDays: 10,
    syncIntervalMin: 0,
  };
}

describe('synchronisation Google Health', () => {
  let stub: Stub;
  beforeAll(async () => {
    stub = await startStub();
  });
  afterAll(() => new Promise<void>((r) => stub.server.close(() => r())));
  afterEach(() => {
    configureGoogle(null);
    stub.refreshError = null;
    stub.tokenCalls = [];
    stub.dataCalls = [];
    stub.scope = 'x';
    stub.calories = null;
    stub.calorieCalls = [];
  });

  it('sans configuration : inerte, 503, et aucun avertissement', async () => {
    configureGoogle(null);
    expect((await getGoogleStatus()).status).toBe('not_configured');
    const res = await request(app).post('/api/v1/google/sync').set(auth).send({});
    expect(res.status).toBe(503);
    const missing = await getMissingData({ from: '2026-12-01', to: '2026-12-02' });
    expect(missing.warnings).toBeUndefined();
  });

  it("importe la nuit, calcule le score estimé, et garde ce qui a été saisi à la main", async () => {
    configureGoogle(settingsFor(stub));
    const wake = addDays(today(), -1);
    stub.points = { sleep: [sleepPoint(wake)], ...dailyPoints(wake) };
    // Saisie manuelle préalable : score d'aptitude, score affiché, note.
    await upsertNight(ctx, wake, { readiness_score: 77, sleep_score: 84, notes: 'saisi par Claude' });
    await storeAuthorization({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 0 });

    const res = await request(app).post('/api/v1/google/sync').set(auth).send({ days: 3 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ nights_written: 1, wake_dates: [wake], errors: [] });

    const [n] = await query<Record<string, unknown>>('SELECT * FROM nights WHERE wake_date = $1', [wake]);
    expect(n).toMatchObject({
      readiness_score: 77,
      sleep_score: 84,
      notes: 'saisi par Claude',
      light_min: 231,
      deep_min: 68,
      rem_min: 103,
      awake_count: 4,
      full_awakenings: 2,
      hrv_entropy: 2.5,
      resting_hr: 54,
      sleep_score_estimated: 74.66,
      source: 'import_health',
    });
    expect((n!.field_times as Record<string, { source: string }>).hrv_entropy!.source).toBe('import');

    // Requêtes envoyées : jeton renouvelé, filtre par date de réveil, montre seulement.
    expect(stub.tokenCalls[0]!.get('grant_type')).toBe('refresh_token');
    expect(stub.tokenCalls[0]!.get('refresh_token')).toBe('refresh-1');
    const sleepCall = stub.dataCalls.find((u) => u.pathname.includes('/sleep/'))!;
    expect(sleepCall.searchParams.get('filter')).toBe(
      `sleep.interval.civil_end_time >= "${addDays(today(), -2)}" AND sleep.interval.civil_end_time < "${addDays(today(), 1)}"`,
    );
    expect(sleepCall.searchParams.get('dataSourceFamily')).toBe('users/me/dataSourceFamilies/google-wearables');
    expect(stub.dataCalls).toHaveLength(6);

    // Jetons : chiffrés en base, rotation du jeton de renouvellement conservée.
    const [row] = await query<{ refresh_token_enc: string; access_token_enc: string }>('SELECT * FROM google_auth');
    expect(JSON.stringify(row)).not.toMatch(/refresh-rotated|access-2/);
    expect(decryptSecret(row!.refresh_token_enc, parseTokenKey(KEY_HEX))).toBe('refresh-rotated');

    // Rejouer sans changement : aucune écriture (ni audit, ni horodatage), pas de nouveau renouvellement.
    const auditCount = async () => ((await query<{ n: number }>('SELECT count(*)::int AS n FROM audit_log'))[0]!).n;
    const before = await auditCount();
    const recordedBefore = (await query<{ recorded_at: string }>('SELECT recorded_at FROM nights'))[0]!.recorded_at;
    const again = await syncGoogleHealth(ctx, { days: 3 });
    expect(again).toMatchObject({ nights_written: 0, nights_unchanged: 1 });
    expect(await auditCount()).toBe(before);
    expect((await query<{ recorded_at: string }>('SELECT recorded_at FROM nights'))[0]!.recorded_at).toBe(recordedBefore);
    expect(stub.tokenCalls).toHaveLength(1);
    expect((await query('SELECT * FROM nights')).length).toBe(1);

    // Une valeur qui change chez Google : seul ce champ est réécrit.
    (stub.points['daily-resting-heart-rate']![0] as { dailyRestingHeartRate: { beatsPerMinute: string } }).dailyRestingHeartRate.beatsPerMinute = '56';
    const changed = await syncGoogleHealth(ctx, { days: 3 });
    expect(changed).toMatchObject({ nights_written: 1, nights_unchanged: 0 });
    const [lastAudit] = await query<{ payload: Record<string, unknown> }>('SELECT payload FROM audit_log ORDER BY id DESC LIMIT 1');
    expect(lastAudit!.payload).toEqual({ resting_hr: 56, source: 'import_health' });

    const status = await request(app).get('/api/v1/google/status').set(auth);
    expect(status.body).toMatchObject({ configured: true, authorized: true, status: 'ok', last_sync_nights: 1 });
    expect(JSON.stringify(status.body)).not.toMatch(/refresh|access-/);
  });

  it('autorisation refusée par Google : 409, état reauth_required, signalé dans les données manquantes', async () => {
    configureGoogle(settingsFor(stub));
    stub.refreshError = 'invalid_grant';
    await storeAuthorization({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 0 });

    const res = await request(app).post('/api/v1/google/sync').set(auth).send({});
    expect(res.status).toBe(409);
    expect(res.body.detail).toContain('google-auth.js');
    const status = await getGoogleStatus();
    expect(status.status).toBe('reauth_required');
    expect(status.action).toContain('google-auth.js');
    const missing = await getMissingData({ from: '2026-12-01', to: '2026-12-02' });
    expect(missing.warnings?.[0]).toContain('reauth_required');

    // Une nouvelle autorisation remet l'état à ok.
    stub.refreshError = null;
    await storeAuthorization({ access_token: 'access-9', refresh_token: 'refresh-9', expires_in: 0 });
    expect((await getGoogleStatus()).status).toBe('ok');
  });

  it("jeton d'accès refusé avant son expiration : un renouvellement forcé, puis succès", async () => {
    configureGoogle(settingsFor(stub));
    const wake = addDays(today(), -1);
    stub.points = { sleep: [sleepPoint(wake)], ...dailyPoints(wake) };
    // access-1 encore valide une heure, mais le faux Google n'accepte que access-2.
    await storeAuthorization({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600 });
    const r = await syncGoogleHealth(ctx, { days: 3 });
    expect(r.nights_written).toBe(1);
    expect(stub.tokenCalls).toHaveLength(1);
    expect((await getGoogleStatus()).status).toBe('ok');
  });

  it('calories : lues par jour, découpées par 14 jours, et utilisées comme cible', async () => {
    configureGoogle(settingsFor(stub));
    stub.points = {};
    stub.scope = GOOGLE_SCOPES.join(' ');
    const point = (day: string, kcalSum: unknown) => ({ civilStartTime: { date: ymd(day), time: {} }, civilEndTime: { date: ymd(addDays(day, 1)), time: {} }, totalCalories: { kcalSum } });
    const yesterday = addDays(today(), -1);
    stub.calories = [point(yesterday, 2460.779787), point(today(), '900.5'), { civilStartTime: { date: ymd('2026-01-01') } }];
    await storeAuthorization({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 0 });
    const r = await syncGoogleHealth(ctx, { days: 20 });
    expect(r.calories).toEqual({ status: 'ok', days: 2 });
    expect(stub.calorieCalls.map((c) => [c.range.start.date, c.range.end.date])).toEqual([
      [ymd(addDays(today(), -19)), ymd(addDays(today(), -5))],
      [ymd(addDays(today(), -5)), ymd(addDays(today(), 1))],
    ]);
    const n = await getNutrition(yesterday);
    expect(n).toMatchObject({ energy_basis: 'measured', burned_kcal: 2460.8, profile_missing: ['weight_kg', 'sex'] });
    expect((await getNutrition(today())).energy_basis).toBeNull();
    expect(await getGoogleStatus()).toMatchObject({ calories_authorized: true, calories_last_day: today() });
    expect((await getGoogleStatus()).action).toBeUndefined();
    // Une ligne de calories ne fait pas passer les facteurs du jour pour saisis.
    expect((await getMissingData({ from: yesterday, to: yesterday })).days[0]!.missing).toContain('factors');
  });

  it("calories non autorisées ou en erreur : les nuits s'importent quand même", async () => {
    configureGoogle(settingsFor(stub));
    const wake = addDays(today(), -1);
    stub.points = { sleep: [sleepPoint(wake)], ...dailyPoints(wake) };
    await storeAuthorization({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 0 });
    const old = await syncGoogleHealth(ctx, { days: 3 });
    expect(old).toMatchObject({ nights_written: 1, calories: { status: 'not_authorized' } });
    expect(stub.calorieCalls).toHaveLength(0);
    expect(await getGoogleStatus()).toMatchObject({ status: 'ok', calories_authorized: false });
    expect((await getGoogleStatus()).action).toContain('google-auth.js');

    stub.scope = GOOGLE_SCOPES.join(' ');
    await storeAuthorization({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 0 });
    const refused = await syncGoogleHealth(ctx, { days: 3 });
    expect(refused).toMatchObject({ nights_unchanged: 1, calories: { status: 'error', days: 0 } });
    expect((await getGoogleStatus()).status).toBe('ok');
  });

  it("secret client refusé : erreur de configuration, pas une réautorisation", async () => {
    configureGoogle(settingsFor(stub));
    stub.refreshError = 'invalid_client';
    await storeAuthorization({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 0 });
    const res = await request(app).post('/api/v1/google/sync').set(auth).send({});
    expect(res.status).toBe(502);
    expect(res.body.detail).toContain('GOOGLE_CLIENT_SECRET');
    expect((await getGoogleStatus()).status).toBe('error');
  });

  it("jamais autorisé : 409 avec la marche à suivre", async () => {
    configureGoogle(settingsFor(stub));
    const res = await request(app).post('/api/v1/google/sync').set(auth).send({});
    expect(res.status).toBe(409);
    expect((await getGoogleStatus()).status).toBe('not_authorized');
  });
});
