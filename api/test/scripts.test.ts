import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { query } from '../src/db.js';
import { getSummary } from '../src/services/analysis.js';
import { openApiText } from '../scripts/gen-openapi.js';
import { durationToMinutes, normalizeDate, parseMap, transformCsv } from '../scripts/import-file.js';
import { purgeDemo } from '../scripts/purge.js';
import { seedDemo } from '../scripts/seed-demo.js';
import { createMeal } from '../src/services/meals.js';
import { scriptCtx } from '../src/audit.js';

describe('openapi.json', () => {
  it('est à jour (sinon : npx tsx scripts/gen-openapi.ts)', async () => {
    const committed = await readFile(path.resolve(import.meta.dirname, '..', 'openapi.json'), 'utf8');
    expect(committed).toBe(openApiText());
  });
});

describe('données de démonstration et purge', () => {
  it('crée une semaine complète, refuse un second passage, puis purge sans toucher aux vraies données', async () => {
    await createMeal(scriptCtx('test'), {
      eaten_at: '2026-12-01T12:00', meal_type: 'lunch', description: 'vrai repas', input_detail: 'photo_only',
      nutrients: { energy_kcal: { min: 400, max: 600, best: 500 } }, confidence: 'C',
    });
    await seedDemo('2026-11-23');
    const summary = await getSummary({ from: '2026-11-23', to: '2026-11-29' });
    expect(summary.complete_days).toBe(7);
    expect(summary.good_nights).toBe(4);
    expect(summary.bad_nights).toBe(3);
    await expect(seedDemo('2026-11-23')).rejects.toThrow(/purge --demo/);

    const purged = await purgeDemo();
    expect(purged.nights).toBe(7);
    expect(purged.recipes).toBe(2);
    const left = await query<{ description: string }>('SELECT description FROM meals');
    expect(left).toEqual([{ description: 'vrai repas' }]);
  });
});

describe('script d\'import de fichier', () => {
  it('renomme les colonnes, décale la date et convertit les durées', () => {
    const csv = 'Date;AHI;Total Time;Autre\n2026-12-01;1,8;7:32:00;x\n';
    const out = transformCsv(csv, {
      map: parseMap('Date=wake_date,AHI=ahi,Total Time=usage_min'),
      dateColumn: 'wake_date',
      dateShift: 1,
      durationCols: ['usage_min'],
      keepUnmapped: false,
    });
    expect(out.trim().split('\n')).toEqual(['wake_date,ahi,usage_min', '2026-12-02,"1,8",452']);
  });
  it('normalise les formats de date et de durée', () => {
    expect(normalizeDate('01/12/2026')).toBe('2026-12-01');
    expect(normalizeDate('2026-12-01T22:14:00')).toBe('2026-12-01');
    expect(durationToMinutes('07:30')).toBe('450');
    expect(durationToMinutes('412')).toBe('412');
  });
});
