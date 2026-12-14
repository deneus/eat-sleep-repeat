/** Régénère openapi.json à la racine du dépôt : npx tsx scripts/gen-openapi.ts */
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { buildOpenApi } from '../src/api/openapi.js';

export function openApiText(): string {
  return `${JSON.stringify(buildOpenApi(), null, 2)}\n`;
}

if (process.argv[1]?.endsWith('gen-openapi.ts') || process.argv[1]?.endsWith('gen-openapi.js')) {
  const out = path.resolve(import.meta.dirname, '..', 'openapi.json');
  await writeFile(out, openApiText(), 'utf8');
  console.log(`Écrit : ${out}`);
}
