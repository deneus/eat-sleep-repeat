/**
 * Ingestion d'un export manuel (CSV ou JSON) vers l'API REST.
 * Convertit les colonnes du fichier source vers les colonnes canoniques, décale les dates
 * si besoin, puis envoie à POST /api/v1/import/health ou /api/v1/import/bipap.
 * Rejouer le même fichier ne crée pas de doublon (upserts côté serveur).
 *
 * Variables : API_URL (ex. https://journal.example.org), API_TOKEN
 *
 * Exemples :
 *   node dist/scripts/import-file.js --kind nights --file nuits.csv
 *   node dist/scripts/import-file.js --kind bipap --file oscar-summary.csv \
 *        --map "Date=wake_date,AHI=ahi,Total Time=usage_min" --date-shift 1 --duration-to-min usage_min
 *   node dist/scripts/import-file.js --kind health-json --file export.json
 *   ajouter --dry-run pour voir le CSV canonique sans rien envoyer.
 */
import { readFile } from 'node:fs/promises';
import { parse } from 'csv-parse/sync';
import { stringify } from 'csv-stringify/sync';
import { addDays } from '../src/time.js';

type Kind = 'nights' | 'workouts' | 'factors' | 'bipap' | 'health-json' | 'bipap-json';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** "Source=canonique,Autre=autre" -> Map. */
export function parseMap(spec: string | undefined): Map<string, string> {
  const m = new Map<string, string>();
  if (!spec) return m;
  for (const pair of spec.split(',')) {
    const [from, to] = pair.split('=').map((s) => s.trim());
    if (from && to) m.set(from, to);
  }
  return m;
}

/** "7:32:10" ou "07:32" -> minutes ; nombre -> inchangé. */
export function durationToMinutes(v: string): string {
  const m = /^(\d+):(\d{2})(?::(\d{2}))?$/.exec(v.trim());
  if (!m) return v;
  const minutes = Number(m[1]) * 60 + Number(m[2]) + (m[3] ? Number(m[3]) / 60 : 0);
  return String(Math.round(minutes));
}

/** Normalise une date en YYYY-MM-DD (accepte YYYY-MM-DD..., DD/MM/YYYY). */
export function normalizeDate(v: string): string {
  const s = v.trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{2})\/(\d{2})\/(\d{4})/.exec(s);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  return s;
}

export function transformCsv(
  text: string,
  opts: { map: Map<string, string>; dateColumn: string; dateShift: number; durationCols: string[]; keepUnmapped: boolean },
): string {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? '';
  const delimiter = (firstLine.match(/;/g)?.length ?? 0) > (firstLine.match(/,/g)?.length ?? 0) ? ';' : ',';
  const records = parse(text, { columns: true, skip_empty_lines: true, trim: true, delimiter, bom: true }) as Record<string, string>[];
  const out = records.map((rec) => {
    const row: Record<string, string> = {};
    for (const [k, v] of Object.entries(rec)) {
      const target = opts.map.get(k) ?? (opts.keepUnmapped ? k : undefined);
      if (target) row[target] = v;
    }
    if (row[opts.dateColumn]) {
      const d = normalizeDate(row[opts.dateColumn]!);
      row[opts.dateColumn] = opts.dateShift ? addDays(d, opts.dateShift) : d;
    }
    for (const c of opts.durationCols) if (row[c]) row[c] = durationToMinutes(row[c]!);
    return row;
  });
  const columns = [...new Set(out.flatMap((r) => Object.keys(r)))];
  return stringify(out, { header: true, columns });
}

async function main() {
  const kind = arg('kind') as Kind | undefined;
  const file = arg('file');
  const kinds: Kind[] = ['nights', 'workouts', 'factors', 'bipap', 'health-json', 'bipap-json'];
  if (!kind || !kinds.includes(kind) || !file) {
    console.error(`Usage : import-file --kind ${kinds.join('|')} --file <chemin> [--map "Src=dst,..."] [--date-shift N] [--duration-to-min col1,col2] [--only-mapped] [--dry-run]`);
    process.exit(2);
  }
  const apiUrl = process.env.API_URL?.replace(/\/$/, '');
  const token = process.env.API_TOKEN;
  const dryRun = process.argv.includes('--dry-run');
  if (!dryRun && (!apiUrl || !token)) {
    console.error('API_URL et API_TOKEN sont requis (ou --dry-run)');
    process.exit(2);
  }
  const text = await readFile(file, 'utf8');

  let url: string;
  let body: string;
  let contentType: string;
  if (kind === 'health-json' || kind === 'bipap-json') {
    url = `${apiUrl}/api/v1/import/${kind === 'health-json' ? 'health' : 'bipap'}`;
    body = text;
    contentType = 'application/json';
  } else {
    const dateColumn = kind === 'nights' || kind === 'bipap' ? 'wake_date' : kind === 'factors' ? 'day' : 'started_at';
    body = transformCsv(text, {
      map: parseMap(arg('map')),
      dateColumn: kind === 'workouts' ? '__none__' : dateColumn,
      dateShift: Number(arg('date-shift') ?? 0),
      durationCols: (arg('duration-to-min') ?? '').split(',').filter(Boolean),
      keepUnmapped: !process.argv.includes('--only-mapped'),
    });
    url = kind === 'bipap' ? `${apiUrl}/api/v1/import/bipap` : `${apiUrl}/api/v1/import/health?kind=${kind}`;
    contentType = 'text/csv';
  }

  if (dryRun) {
    console.log(body);
    return;
  }
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': contentType },
    body,
  });
  const out = await res.text();
  console.log(res.status, out);
  if (!res.ok) process.exitCode = 1;
}

if (process.argv[1]?.endsWith('import-file.js') || process.argv[1]?.endsWith('import-file.ts')) {
  await main();
}
