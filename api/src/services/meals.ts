import { z } from 'zod';
import { audit, type Ctx } from '../audit.js';
import { query, tx, type DbClient } from '../db.js';
import { badRequest, notFound } from '../errors.js';
import { scaleNutrients } from '../nutrients.js';
import { DEFAULT_LIMIT, decodeCursor, toPage, type Page } from '../pagination.js';
import { Day, Id, MealCreate, MealPatch, type Nutrients } from '../schemas.js';
import { localDay, normalizeTimestamp, resolveTime } from '../time.js';
import { clean, partialUpdate, softDelete, type Row } from './sql.js';

export const MEAL_COLS = `id, eaten_at, day, meal_type, recipe_id, servings_eaten, description, input_detail,
              nutrients, confidence, photo_ref, deviation, deviation_types, time_source, created_at, updated_at`;
const COLS = MEAL_COLS;

export type Meal = Row & { id: number; eaten_at: string; day: string; meal_type: string; nutrients: Nutrients; deviation?: boolean; deviation_types?: string[] };

export interface RecipeRef {
  id: number;
  nutrients_per_serving: Nutrients;
  confidence: 'A' | 'B' | 'C';
}

export async function loadRecipe(c: DbClient, id: number): Promise<RecipeRef> {
  const [r] = await query<RecipeRef>(
    'SELECT id, nutrients_per_serving, confidence FROM recipes WHERE id = $1 AND deleted_at IS NULL',
    [id],
    c,
  );
  if (!r) throw badRequest(`Recette ${id} introuvable.`, [{ field: 'recipe_id', message: 'Recette inexistante ou supprimée', expected: 'id renvoyé par search_recipes' }]);
  return r;
}

/** Confiance déduite d'une portion de recette : pesé = A, sinon au mieux B (portion estimée). */
function derivedConfidence(inputDetail: string, recipe: RecipeRef): 'A' | 'B' | 'C' {
  if (recipe.confidence === 'C') return 'C';
  return inputDetail === 'weighed' ? 'A' : 'B';
}

export async function createMeal(ctx: Ctx, input: unknown): Promise<Meal> {
  const m = MealCreate.parse(input);
  return tx(async (c) => {
    const { at: eatenAt, source: timeSource } = resolveTime(m.eaten_at, m.time_source);
    let nutrients = m.nutrients;
    let confidence = m.confidence;
    let servings = m.servings_eaten ?? null;
    if (m.recipe_id !== undefined) {
      const recipe = await loadRecipe(c, m.recipe_id);
      servings = servings ?? 1;
      if (nutrients === undefined) {
        nutrients = scaleNutrients(recipe.nutrients_per_serving, servings);
        confidence = confidence ?? derivedConfidence(m.input_detail, recipe);
      }
    }
    const [row] = await query<Meal>(
      `INSERT INTO meals (eaten_at, day, meal_type, recipe_id, servings_eaten, description, input_detail,
                          nutrients, confidence, photo_ref, deviation, deviation_types, time_source)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13)
       RETURNING ${COLS}`,
      [
        eatenAt,
        localDay(eatenAt),
        m.meal_type,
        m.recipe_id ?? null,
        servings,
        m.description,
        m.input_detail,
        JSON.stringify(nutrients ?? {}),
        confidence,
        m.photo_ref ?? null,
        // Un type d'écart implique un écart.
        (m.deviation ?? false) || (m.deviation_types?.length ?? 0) > 0,
        [...new Set(m.deviation_types ?? [])],
        timeSource,
      ],
      c,
    );
    await audit(c, ctx, 'meal', row!.id, m);
    return row!;
  });
}

export async function getMeal(idInput: unknown): Promise<Meal> {
  const id = Id.parse(idInput);
  const [row] = await query<Meal>(`SELECT ${COLS} FROM meals WHERE id = $1 AND deleted_at IS NULL`, [id]);
  if (!row) throw notFound('Repas', id);
  return row;
}

export const MealListQuery = z
  .strictObject({
    day: Day.optional().describe('Un jour précis'),
    from: Day.optional().describe('Début de période (inclus)'),
    to: Day.optional().describe('Fin de période (incluse)'),
    cursor: z.string().max(500).optional(),
    limit: z.coerce.number().int().min(1).max(200).optional(),
  })
  .superRefine((q, ctx) => {
    if (q.day && (q.from || q.to)) {
      ctx.addIssue({ code: 'custom', path: ['day'], message: 'Utiliser soit day, soit from/to' });
    }
    if (q.from && q.to && q.from > q.to) {
      ctx.addIssue({ code: 'custom', path: ['to'], message: 'from doit être <= to' });
    }
  });

export async function listMeals(input: unknown): Promise<Page<Meal>> {
  const q = MealListQuery.parse(input);
  const limit = q.limit ?? DEFAULT_LIMIT;
  const where = ['deleted_at IS NULL'];
  const params: unknown[] = [];
  const add = (sql: string, v: unknown) => {
    params.push(v);
    where.push(sql.replace('?', `$${params.length}`));
  };
  if (q.day) add('day = ?', q.day);
  if (q.from) add('day >= ?', q.from);
  if (q.to) add('day <= ?', q.to);
  if (q.cursor) {
    const [eatenAt, id] = decodeCursor(q.cursor);
    params.push(eatenAt, id);
    where.push(`(eaten_at, id) > ($${params.length - 1}::timestamptz, $${params.length})`);
  }
  params.push(limit + 1);
  const rows = await query<Meal>(
    `SELECT ${COLS} FROM meals WHERE ${where.join(' AND ')} ORDER BY eaten_at, id LIMIT $${params.length}`,
    params,
  );
  return toPage(rows, limit, (r) => r.eaten_at);
}

export async function updateMeal(ctx: Ctx, idInput: unknown, input: unknown): Promise<Meal> {
  const id = Id.parse(idInput);
  const patch = MealPatch.parse(input);
  return tx(async (c) => {
    const [current] = await query<Meal & { recipe_id: number | null; servings_eaten: number | null; input_detail: string }>(
      `SELECT ${COLS} FROM meals WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
      [id],
      c,
    );
    if (!current) throw notFound('Repas', id);
    const fields: Row = { ...patch };
    if (patch.deviation_types !== undefined) {
      fields.deviation_types = [...new Set(patch.deviation_types)];
      if (patch.deviation_types.length > 0) fields.deviation = true;
    }
    if (patch.eaten_at !== undefined) {
      fields.eaten_at = normalizeTimestamp(patch.eaten_at);
      fields.day = localDay(fields.eaten_at as string);
      fields.time_source = patch.time_source ?? 'chat';
    }
    const recipeId = patch.recipe_id !== undefined ? patch.recipe_id : current.recipe_id;
    if (recipeId === null && patch.servings_eaten) {
      throw badRequest('servings_eaten sans recette.', [{ field: 'servings_eaten', message: 'N\'a de sens qu\'avec recipe_id' }]);
    }
    if (recipeId === null) fields.servings_eaten = null;
    // Recette ou portions modifiées sans nutriments fournis : on recalcule depuis la recette.
    const recipeChanged = patch.recipe_id !== undefined || patch.servings_eaten !== undefined;
    if (recipeId !== null && recipeChanged && patch.nutrients === undefined) {
      const recipe = await loadRecipe(c, recipeId);
      const servings = (patch.servings_eaten !== undefined ? patch.servings_eaten : current.servings_eaten) ?? 1;
      fields.servings_eaten = servings;
      fields.nutrients = scaleNutrients(recipe.nutrients_per_serving, servings);
      if (patch.confidence === undefined) {
        fields.confidence = derivedConfidence(patch.input_detail ?? current.input_detail, recipe);
      }
    }
    if (patch.nutrients !== undefined && patch.confidence === undefined && current.confidence === 'C') {
      // Rappel de la règle C sur la valeur stockée.
      for (const [k, r] of Object.entries(patch.nutrients)) {
        if (r && r.max > 0 && r.min === r.max) {
          throw badRequest('Repas de confiance C : fourchettes ouvertes obligatoires.', [
            { field: `nutrients.${k}`, message: 'min doit être < max pour une confiance C' },
          ]);
        }
      }
    }
    const row = await partialUpdate(c, 'meals', id, fields, ['nutrients']);
    if (!row) throw notFound('Repas', id);
    await audit(c, ctx, 'meal', id, patch);
    return clean(row) as Meal;
  });
}

export async function deleteMeal(ctx: Ctx, idInput: unknown): Promise<{ id: number; deleted: true }> {
  const id = Id.parse(idInput);
  return tx(async (c) => {
    const row = await softDelete(c, 'meals', id);
    if (!row) throw notFound('Repas', id);
    await audit(c, ctx, 'meal', id, { deleted: true });
    return { id, deleted: true as const };
  });
}

/** Repas (non supprimés) d'une période de jours, triés par heure. */
export async function mealsForDays(from: string, to: string, c?: DbClient): Promise<Meal[]> {
  return query<Meal>(
    `SELECT ${COLS} FROM meals WHERE deleted_at IS NULL AND day BETWEEN $1 AND $2 ORDER BY eaten_at, id`,
    [from, to],
    c,
  );
}
