/**
 * Registre des routes REST : une seule définition sert au routeur Express
 * et à la génération de openapi.json.
 */
import { z } from 'zod';
import type { Ctx } from '../audit.js';
import { AppError } from '../errors.js';
import {
  BipapFields,
  Day,
  FactorsFields,
  Id,
  MealCreate,
  MealPatch,
  NightFields,
  Pagination,
  PracticeCreate,
  PracticePatch,
  ActivityCreate,
  ActivityPatch,
  RecipeCreate,
  RecipePatch,
  WorkoutCreate,
  WorkoutPatch,
} from '../schemas.js';
import { ExportQuery, RangeOnly, buildDailyRows, getDay, getSummary, rowsToCsv } from '../services/analysis.js';
import { CorrelationQuery, getCorrelations } from '../services/correlations.js';
import { RangeQuery, listDated, upsertBipap, upsertFactors, upsertNight } from '../services/daily.js';
import { BipapImport, CsvKind, HealthImport, importBipap, importBipapCsv, importHealth, importHealthCsv } from '../services/imports.js';
import { MealListQuery, createMeal, deleteMeal, getMeal, listMeals, updateMeal } from '../services/meals.js';
import { RecipeSearch, createRecipe, deleteRecipe, getRecipe, listRecipes, searchRecipes, updateRecipe } from '../services/recipes.js';
import { createPractice, deletePractice, listPractices, updatePractice } from '../services/practices.js';
import { createActivity, deleteActivity, listActivities, updateActivity } from '../services/activities.js';
import { ProfileFields, getNutrition, getProfile, setProfile } from '../services/nutrition.js';
import { createWorkout, deleteWorkout, getWorkout, listWorkouts, updateWorkout } from '../services/workouts.js';
import { GoogleSyncInput, getGoogleStatus, syncGoogleHealth } from '../google/sync.js';

export interface HandlerInput {
  params: Record<string, string>;
  query: unknown;
  body: unknown;
  ctx: Ctx;
  contentType: string;
}

export interface HandlerResult {
  status?: number;
  body: unknown;
  /** Réponse non JSON (CSV). */
  raw?: { contentType: string; filename?: string };
}

export interface RouteDef {
  method: 'get' | 'post' | 'put' | 'patch' | 'delete';
  /** Chemin style Express (":id"), relatif à /api/v1. */
  path: string;
  tag: string;
  summary: string;
  params?: z.ZodObject;
  query?: z.ZodType;
  body?: z.ZodType;
  /** Accepte aussi text/csv. */
  csv?: boolean;
  csvResponse?: boolean;
  successStatus?: number;
  handler: (i: HandlerInput) => Promise<HandlerResult | unknown>;
}

const IdParam = z.strictObject({ id: Id });
const DayParam = z.strictObject({ day: Day });
const WakeParam = z.strictObject({ wake_date: Day });

const isCsv = (ct: string) => /^text\/csv\b/i.test(ct);

export const routes: RouteDef[] = [
  // Recettes ---------------------------------------------------------------
  { method: 'get', path: '/recipes', tag: 'recipes', summary: 'Lister les recettes (paginé)', query: Pagination, handler: ({ query }) => listRecipes(query) },
  { method: 'post', path: '/recipes', tag: 'recipes', summary: 'Créer une recette', body: RecipeCreate, successStatus: 201, handler: ({ ctx, body }) => createRecipe(ctx, body) },
  { method: 'get', path: '/recipes/search', tag: 'recipes', summary: 'Rechercher une recette (nom, alias, tags ; sans accents)', query: RecipeSearch, handler: ({ query }) => searchRecipes(query) },
  { method: 'get', path: '/recipes/:id', tag: 'recipes', summary: 'Lire une recette', params: IdParam, handler: ({ params }) => getRecipe(params.id) },
  { method: 'patch', path: '/recipes/:id', tag: 'recipes', summary: 'Modifier une recette (champs envoyés seulement)', params: IdParam, body: RecipePatch, handler: ({ ctx, params, body }) => updateRecipe(ctx, params.id, body) },
  { method: 'delete', path: '/recipes/:id', tag: 'recipes', summary: 'Supprimer une recette (logique)', params: IdParam, handler: ({ ctx, params }) => deleteRecipe(ctx, params.id) },

  // Repas --------------------------------------------------------------------
  { method: 'get', path: '/meals', tag: 'meals', summary: 'Lister les repas (?day= ou ?from=&to=, paginé)', query: MealListQuery, handler: ({ query }) => listMeals(query) },
  { method: 'post', path: '/meals', tag: 'meals', summary: 'Enregistrer un repas', body: MealCreate, successStatus: 201, handler: ({ ctx, body }) => createMeal(ctx, body) },
  { method: 'get', path: '/meals/:id', tag: 'meals', summary: 'Lire un repas', params: IdParam, handler: ({ params }) => getMeal(params.id) },
  { method: 'patch', path: '/meals/:id', tag: 'meals', summary: 'Modifier un repas', params: IdParam, body: MealPatch, handler: ({ ctx, params, body }) => updateMeal(ctx, params.id, body) },
  { method: 'delete', path: '/meals/:id', tag: 'meals', summary: 'Supprimer un repas (logique)', params: IdParam, handler: ({ ctx, params }) => deleteMeal(ctx, params.id) },

  // Nuits / BiPAP / facteurs ------------------------------------------------------
  { method: 'put', path: '/nights/:wake_date', tag: 'nights', summary: 'Upsert partiel d\'une nuit (date du réveil)', params: WakeParam, body: NightFields, handler: ({ ctx, params, body }) => upsertNight(ctx, params.wake_date, body) },
  { method: 'get', path: '/nights', tag: 'nights', summary: 'Nuits d\'une période (par wake_date)', query: RangeQuery, handler: ({ query }) => listDated('nights', query) },
  { method: 'put', path: '/bipap/:wake_date', tag: 'bipap', summary: 'Upsert partiel d\'une nuit BiPAP', params: WakeParam, body: BipapFields, handler: ({ ctx, params, body }) => upsertBipap(ctx, params.wake_date, body) },
  { method: 'get', path: '/bipap', tag: 'bipap', summary: 'Nuits BiPAP d\'une période', query: RangeQuery, handler: ({ query }) => listDated('bipap', query) },
  { method: 'put', path: '/factors/:day', tag: 'factors', summary: 'Upsert partiel des facteurs du jour (seuls les champs envoyés changent)', params: DayParam, body: FactorsFields, handler: ({ ctx, params, body }) => upsertFactors(ctx, params.day, body) },
  { method: 'get', path: '/factors', tag: 'factors', summary: 'Facteurs d\'une période', query: RangeQuery, handler: ({ query }) => listDated('factors', query) },

  // Sport --------------------------------------------------------------------
  { method: 'get', path: '/workouts', tag: 'workouts', summary: 'Séances d\'une période (paginé)', query: RangeQuery, handler: ({ query }) => listWorkouts(query) },
  { method: 'post', path: '/workouts', tag: 'workouts', summary: 'Enregistrer une séance', body: WorkoutCreate, successStatus: 201, handler: ({ ctx, body }) => createWorkout(ctx, body) },
  { method: 'get', path: '/workouts/:id', tag: 'workouts', summary: 'Lire une séance', params: IdParam, handler: ({ params }) => getWorkout(params.id) },
  { method: 'patch', path: '/workouts/:id', tag: 'workouts', summary: 'Modifier une séance', params: IdParam, body: WorkoutPatch, handler: ({ ctx, params, body }) => updateWorkout(ctx, params.id, body) },
  { method: 'delete', path: '/workouts/:id', tag: 'workouts', summary: 'Supprimer une séance (logique)', params: IdParam, handler: ({ ctx, params }) => deleteWorkout(ctx, params.id) },

  // Pratiques corporelles ------------------------------------------------------------
  { method: 'get', path: '/practices', tag: 'practices', summary: 'Pratiques (acupression, auto-massage...) d\'une période', query: RangeQuery, handler: ({ query }) => listPractices(query) },
  { method: 'post', path: '/practices', tag: 'practices', summary: 'Enregistrer une pratique corporelle', body: PracticeCreate, successStatus: 201, handler: ({ ctx, body }) => createPractice(ctx, body) },
  { method: 'patch', path: '/practices/:id', tag: 'practices', summary: 'Modifier une pratique', params: IdParam, body: PracticePatch, handler: ({ ctx, params, body }) => updatePractice(ctx, params.id, body) },
  { method: 'delete', path: '/practices/:id', tag: 'practices', summary: 'Supprimer une pratique (logique)', params: IdParam, handler: ({ ctx, params }) => deletePractice(ctx, params.id) },

  // Activités ---------------------------------------------------------------------------
  { method: 'get', path: '/activities', tag: 'activities', summary: 'Activités (écrans, lecture, sorties...) d\'une période', query: RangeQuery, handler: ({ query }) => listActivities(query) },
  { method: 'post', path: '/activities', tag: 'activities', summary: 'Enregistrer une activité', body: ActivityCreate, successStatus: 201, handler: ({ ctx, body }) => createActivity(ctx, body) },
  { method: 'patch', path: '/activities/:id', tag: 'activities', summary: 'Modifier une activité', params: IdParam, body: ActivityPatch, handler: ({ ctx, params, body }) => updateActivity(ctx, params.id, body) },
  { method: 'delete', path: '/activities/:id', tag: 'activities', summary: 'Supprimer une activité (logique)', params: IdParam, handler: ({ ctx, params }) => deleteActivity(ctx, params.id) },

  // Vues et analyse --------------------------------------------------------------
  { method: 'get', path: '/days/:day', tag: 'analysis', summary: 'Vue complète d\'un jour (repas, totaux, facteurs, sport, nuit suivante, BiPAP, lune)', params: DayParam, handler: ({ params }) => getDay(params.day) },
  { method: 'get', path: '/days/:day/nutrition', tag: 'analysis', summary: 'Bilan nutritionnel d\'un jour (quantités, cibles, pourcentages, manques)', params: DayParam, handler: ({ params }) => getNutrition(params.day) },
  { method: 'get', path: '/profile', tag: 'profile', summary: 'Profil servant aux cibles nutritionnelles', handler: () => getProfile() },
  { method: 'put', path: '/profile', tag: 'profile', summary: 'Mettre à jour le profil (seuls les champs envoyés changent)', body: ProfileFields, handler: ({ ctx, body }) => setProfile(ctx, body) },
  {
    method: 'get',
    path: '/export/daily',
    tag: 'analysis',
    summary: 'Une ligne par jour (J = repas, sport, facteurs du jour J + nuit J -> J+1)',
    query: ExportQuery,
    csvResponse: true,
    handler: async ({ query }) => {
      const q = ExportQuery.parse(query);
      const detail = q.nutrients ?? 'range';
      const rows = await buildDailyRows(q.from, q.to, detail);
      if (q.format === 'csv') {
        return { body: rowsToCsv(rows, detail), raw: { contentType: 'text/csv; charset=utf-8', filename: `export-${q.from}_${q.to}.csv` } } satisfies HandlerResult;
      }
      return { from: q.from, to: q.to, rows };
    },
  },
  { method: 'get', path: '/stats/summary', tag: 'analysis', summary: 'Jours complets, bonnes et mauvaises nuits, champs manquants', query: RangeOnly, handler: ({ query }) => getSummary(query) },
  { method: 'get', path: '/stats/correlations', tag: 'analysis', summary: 'Corrélations de Spearman avec la cible (refus de conclure si n < 20)', query: CorrelationQuery, handler: ({ query }) => getCorrelations(query) },

  // Imports ----------------------------------------------------------------------
  {
    method: 'post',
    path: '/import/health',
    tag: 'imports',
    summary: 'Import santé en lot (JSON, ou CSV avec ?kind=nights|workouts|factors). Idempotent.',
    body: HealthImport,
    query: z.strictObject({ kind: CsvKind.optional() }),
    csv: true,
    handler: ({ ctx, body, query, contentType }) => {
      if (isCsv(contentType)) {
        const kind = (query as { kind?: string }).kind;
        if (!kind) {
          throw new AppError(422, 'Données invalides', 'Paramètre kind obligatoire pour un CSV.', [
            { field: 'kind', message: 'Obligatoire avec text/csv', expected: 'nights | workouts | factors' },
          ]);
        }
        return importHealthCsv(ctx, kind, String(body ?? ''));
      }
      return importHealth(ctx, body);
    },
  },
  {
    method: 'post',
    path: '/import/bipap',
    tag: 'imports',
    summary: 'Import BiPAP en lot (JSON ou CSV canonique). Idempotent.',
    body: BipapImport,
    csv: true,
    handler: ({ ctx, body, contentType }) => (isCsv(contentType) ? importBipapCsv(ctx, String(body ?? '')) : importBipap(ctx, body)),
  },

  // Google Health ------------------------------------------------------------------
  { method: 'get', path: '/google/status', tag: 'imports', summary: 'État de l\'import Google Health (sans jeton)', handler: () => getGoogleStatus() },
  {
    method: 'post',
    path: '/google/sync',
    tag: 'imports',
    summary: 'Relit les dernières nuits dans Google Health (stades, VFC et entropie, FC, SpO2, respiration, température). Idempotent.',
    body: GoogleSyncInput,
    handler: ({ ctx, body }) => syncGoogleHealth(ctx, body ?? {}),
  },
];
