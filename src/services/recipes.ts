import { z } from 'zod';
import { audit, type Ctx } from '../audit.js';
import { query, tx } from '../db.js';
import { notFound } from '../errors.js';
import { DEFAULT_LIMIT, decodeCursor, toPage, type Page } from '../pagination.js';
import { Id, Pagination, RecipeCreate, RecipePatch } from '../schemas.js';
import { clean, escapeLike, partialUpdate, softDelete, type Row } from './sql.js';

const COLS = `id, name, aliases, description, servings, serving_weight_g, ingredients,
              nutrients_per_serving, confidence, tags, notes, created_at, updated_at`;
const JSON_COLS = ['ingredients', 'nutrients_per_serving'] as const;

export type Recipe = Row & { id: number };

export async function createRecipe(ctx: Ctx, input: unknown): Promise<Recipe> {
  const r = RecipeCreate.parse(input);
  return tx(async (c) => {
    const [row] = await query<Recipe>(
      `INSERT INTO recipes (name, aliases, description, servings, serving_weight_g, ingredients,
                            nutrients_per_serving, confidence, tags, notes)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10)
       RETURNING ${COLS}`,
      [
        r.name,
        r.aliases ?? [],
        r.description ?? null,
        r.servings ?? 1,
        r.serving_weight_g ?? null,
        JSON.stringify(r.ingredients ?? []),
        JSON.stringify(r.nutrients_per_serving),
        r.confidence,
        r.tags ?? [],
        r.notes ?? null,
      ],
      c,
    );
    await audit(c, ctx, 'recipe', row!.id, r);
    return row!;
  });
}

export async function getRecipe(idInput: unknown): Promise<Recipe> {
  const id = Id.parse(idInput);
  const [row] = await query<Recipe>(`SELECT ${COLS} FROM recipes WHERE id = $1 AND deleted_at IS NULL`, [id]);
  if (!row) throw notFound('Recette', id);
  return row;
}

export async function listRecipes(input: unknown): Promise<Page<Recipe>> {
  const { cursor, limit = DEFAULT_LIMIT } = Pagination.parse(input);
  const after = cursor ? decodeCursor(cursor)[1] : 0;
  const rows = await query<Recipe>(
    `SELECT ${COLS} FROM recipes WHERE deleted_at IS NULL AND id > $1 ORDER BY id LIMIT $2`,
    [after, limit + 1],
  );
  return toPage(rows, limit, (r) => r.id);
}

export const RecipeSearch = z.strictObject({
  q: z.string().trim().min(1).max(200).describe('Mots cherchés dans le nom, les alias, les tags et la description (sans accents ni casse)'),
  limit: z.coerce.number().int().min(1).max(50).optional(),
});

/** Recherche insensible à la casse et aux accents ; tous les mots doivent apparaître. */
export async function searchRecipes(input: unknown): Promise<{ items: Recipe[] }> {
  const { q, limit = 20 } = RecipeSearch.parse(input);
  const words = q.split(/\s+/).filter(Boolean).slice(0, 10);
  const haystack = `lower(f_unaccent(name || ' ' || array_to_string(aliases, ' ') || ' ' ||
                    array_to_string(tags, ' ') || ' ' || coalesce(description, '')))`;
  const conds = words.map((_, i) => `${haystack} LIKE '%' || lower(f_unaccent($${i + 1})) || '%'`);
  const qIdx = words.length + 1;
  const rows = await query<Recipe>(
    `SELECT ${COLS} FROM recipes
     WHERE deleted_at IS NULL AND ${conds.join(' AND ')}
     ORDER BY (lower(f_unaccent(name)) = lower(f_unaccent($${qIdx}))) DESC, length(name), id
     LIMIT $${qIdx + 1}`,
    [...words.map(escapeLike), q, limit],
  );
  return { items: rows };
}

export async function updateRecipe(ctx: Ctx, idInput: unknown, input: unknown): Promise<Recipe> {
  const id = Id.parse(idInput);
  const patch = RecipePatch.parse(input);
  return tx(async (c) => {
    const row = await partialUpdate(c, 'recipes', id, patch, JSON_COLS);
    if (!row) throw notFound('Recette', id);
    await audit(c, ctx, 'recipe', id, patch);
    return clean(row) as Recipe;
  });
}

export async function deleteRecipe(ctx: Ctx, idInput: unknown): Promise<{ id: number; deleted: true }> {
  const id = Id.parse(idInput);
  return tx(async (c) => {
    const row = await softDelete(c, 'recipes', id);
    if (!row) throw notFound('Recette', id);
    await audit(c, ctx, 'recipe', id, { deleted: true });
    return { id, deleted: true as const };
  });
}
