/**
 * Imports en lot, idempotents : rejouer le même fichier ne crée aucun doublon.
 * - nuits, BiPAP, facteurs : upsert partiel par date ;
 * - séances : upsert par clé naturelle (source, started_at).
 * Tout le lot passe dans une transaction : une ligne invalide annule l'import entier.
 */
import { parse } from 'csv-parse/sync';
import { z } from 'zod';
import type { Ctx } from '../audit.js';
import { tx } from '../db.js';
import { AppError, fromZodError, type FieldError } from '../errors.js';
import { BipapWithDate, FactorsWithDay, NightWithDate } from '../schemas.js';
import { upsertBipap, upsertFactors, upsertNight } from './daily.js';
import { WorkoutImportRow, upsertWorkoutImport } from './workouts.js';

const MAX_ROWS = 5000;

export const HealthImport = z.strictObject({
  nights: z.array(NightWithDate).max(MAX_ROWS).optional(),
  workouts: z.array(WorkoutImportRow).max(MAX_ROWS).optional(),
  factors: z.array(FactorsWithDay).max(MAX_ROWS).optional(),
});
export type HealthImport = z.infer<typeof HealthImport>;

export const BipapImport = z.strictObject({
  nights: z.array(BipapWithDate).min(1).max(MAX_ROWS),
});

export const CsvKind = z.enum(['nights', 'workouts', 'factors']);

interface Counts {
  created: number;
  updated: number;
}

const STRING_FIELDS = new Set(['notes', 'type', 'source', 'description', 'name', 'dose']);
const BOOLEAN_FIELDS = new Set(['screens_late', 'walk_podcast']);

function coerceCell(field: string, raw: string): unknown {
  const v = raw.trim();
  if (v === '') return undefined; // cellule vide = champ absent (non modifié)
  if (v.toLowerCase() === 'null') return null; // "null" explicite = vider le champ
  if (STRING_FIELDS.has(field)) return v;
  if (BOOLEAN_FIELDS.has(field)) {
    if (/^(1|true|oui|yes)$/i.test(v)) return true;
    if (/^(0|false|non|no)$/i.test(v)) return false;
    return v;
  }
  if (/^[[{]/.test(v)) {
    try {
      return JSON.parse(v);
    } catch {
      return v;
    }
  }
  if (/^-?\d+([.,]\d+)?$/.test(v)) return Number(v.replace(',', '.'));
  return v;
}

/** Lit un CSV (séparateur , ou ; détecté sur l'en-tête) en objets aux noms de colonnes canoniques. */
export function parseCsv(text: string): Record<string, unknown>[] {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? '';
  const delimiter = (firstLine.match(/;/g)?.length ?? 0) > (firstLine.match(/,/g)?.length ?? 0) ? ';' : ',';
  let records: Record<string, string>[];
  try {
    records = parse(text, { columns: true, skip_empty_lines: true, trim: true, delimiter, bom: true }) as Record<string, string>[];
  } catch (err) {
    throw new AppError(422, 'CSV illisible', (err as Error).message);
  }
  if (records.length > MAX_ROWS) {
    throw new AppError(422, 'Fichier trop gros', `Maximum ${MAX_ROWS} lignes par import ; découper le fichier.`);
  }
  return records.map((rec) => {
    const out: Record<string, unknown> = {};
    for (const [k, raw] of Object.entries(rec)) {
      const field = k.trim();
      const value = coerceCell(field, raw ?? '');
      if (value !== undefined) out[field] = value;
    }
    return out;
  });
}

/** Préfixe les erreurs de validation par la ligne CSV (en-tête = ligne 1). */
function csvErrors(err: z.ZodError, kind: string): AppError {
  const base = fromZodError(err);
  const errors: FieldError[] = (base.errors ?? []).map((e) => {
    const m = e.field.match(new RegExp(`^${kind}\\.(\\d+)\\.?(.*)$`));
    if (!m) return e;
    return { ...e, field: `ligne ${Number(m[1]) + 2}${m[2] ? ` : ${m[2]}` : ''}` };
  });
  return new AppError(422, 'Données invalides', base.detail, errors);
}

export async function importHealth(ctx: Ctx, payload: HealthImport | unknown) {
  const data = HealthImport.parse(payload);
  return tx(async (c) => {
    const result: Record<string, Counts> = {};
    const bump = (k: string, created: boolean) => {
      const r = (result[k] ??= { created: 0, updated: 0 });
      if (created) r.created++;
      else r.updated++;
    };
    for (const n of data.nights ?? []) {
      const { wake_date, ...fields } = n;
      const row = await upsertNight(ctx, wake_date, { source: 'import_health', ...fields }, c, { timeSource: 'import' });
      bump('nights', row.created);
    }
    for (const w of data.workouts ?? []) {
      const row = await upsertWorkoutImport(ctx, { source: 'import_health', ...w }, c);
      bump('workouts', row.created);
    }
    for (const f of data.factors ?? []) {
      const { day, ...fields } = f;
      const row = await upsertFactors(ctx, day, fields, c, { timeSource: 'import' });
      bump('factors', row.created);
    }
    return { imported: result };
  });
}

export async function importHealthCsv(ctx: Ctx, kindInput: unknown, csv: string) {
  const kind = CsvKind.parse(kindInput);
  const rows = parseCsv(csv);
  const parsed = HealthImport.safeParse({ [kind]: rows });
  if (!parsed.success) throw csvErrors(parsed.error, kind);
  return importHealth(ctx, parsed.data);
}

export async function importBipap(ctx: Ctx, payload: unknown) {
  const data = BipapImport.parse(payload);
  return tx(async (c) => {
    const counts: Counts = { created: 0, updated: 0 };
    for (const b of data.nights) {
      const { wake_date, ...fields } = b;
      const row = await upsertBipap(ctx, wake_date, { source: 'import_csv', ...fields }, c, { timeSource: 'import' });
      if (row.created) counts.created++;
      else counts.updated++;
    }
    return { imported: { bipap: counts } };
  });
}

export async function importBipapCsv(ctx: Ctx, csv: string) {
  const rows = parseCsv(csv);
  const parsed = BipapImport.safeParse({ nights: rows });
  if (!parsed.success) throw csvErrors(parsed.error, 'nights');
  return importBipap(ctx, parsed.data);
}
