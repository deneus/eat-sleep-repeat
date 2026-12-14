import { AppError } from './errors.js';

export const DEFAULT_LIMIT = 50;

export interface Page<T> {
  items: T[];
  /** À renvoyer tel quel dans `cursor` pour la page suivante ; null = dernière page. */
  next_cursor: string | null;
}

/** Curseur opaque : la clé de tri et l'id du dernier élément de la page. */
export function encodeCursor(sortValue: string | number, id: number): string {
  return Buffer.from(JSON.stringify([sortValue, id]), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string): [string | number, number] {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      (typeof parsed[0] === 'string' || typeof parsed[0] === 'number') &&
      typeof parsed[1] === 'number'
    ) {
      return [parsed[0], parsed[1]];
    }
  } catch {
    // ignoré : erreur ci-dessous
  }
  throw new AppError(422, 'Données invalides', 'Curseur invalide : réutiliser next_cursor tel quel.', [
    { field: 'cursor', message: 'Curseur invalide' },
  ]);
}

/** Construit une page à partir de limit+1 lignes lues. */
export function toPage<T extends { id: number }>(rows: T[], limit: number, sortKey: (row: T) => string | number): Page<T> {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const last = items[items.length - 1];
  return { items, next_cursor: hasMore && last ? encodeCursor(sortKey(last), last.id) : null };
}
