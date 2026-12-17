/**
 * Serveur MCP : un outil par action, descriptions en français, schémas d'entrée stricts.
 * Les outils appellent la même couche de services que l'API REST (mêmes validations,
 * même journal d'audit), dans le même processus.
 */
import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Ctx } from '../audit.js';
import { toAppError } from '../errors.js';
import {
  BipapWithDate,
  Day,
  FactorsWithDay,
  MealCreate,
  MealPatch,
  NightWithDate,
  PracticeCreate,
  PracticePatch,
  ActivityCreate,
  ActivityPatch,
  RecipeCreate,
  RecipePatch,
  WorkoutCreate,
  WorkoutPatch,
} from '../schemas.js';
import { NutrientDetail, RangeOnly, buildDailyRows, getDay, getMissingData, getSummary, rowsToCsv } from '../services/analysis.js';
import { CorrelationQuery, getCorrelations } from '../services/correlations.js';
import { upsertBipap, upsertFactors, upsertNight } from '../services/daily.js';
import { MealListQuery, createMeal, deleteMeal, listMeals, updateMeal } from '../services/meals.js';
import { RecipeSearch, createRecipe, getRecipe, searchRecipes, updateRecipe } from '../services/recipes.js';
import { createPractice, deletePractice, updatePractice } from '../services/practices.js';
import { ProfileFields, getNutrition, setProfile } from '../services/nutrition.js';
import { createActivity, deleteActivity, updateActivity } from '../services/activities.js';
import { createWorkout, deleteWorkout, updateWorkout } from '../services/workouts.js';
import { addDays, daysBetween } from '../time.js';
import { GoogleSyncInput, getGoogleStatus, syncGoogleHealth } from '../google/sync.js';

export const SERVER_VERSION = '0.1.0';

/** claude.ai tronque au-delà d'environ 150 000 caractères : on reste en dessous. */
export const MAX_RESULT_CHARS = 140_000;
/** export_daily via MCP : au plus 60 jours par appel (pagination par next_from). */
export const MCP_EXPORT_MAX_DAYS = 60;

/**
 * Claude Code coupe les consignes du serveur à 2048 caractères, sans avertir (constaté le 17 décembre 2026).
 * Les règles propres à un outil vont donc dans sa description, limitée à la même longueur par précaution
 * (coupure non constatée sur les descriptions). Un test vérifie les longueurs.
 */
export const MAX_GUIDANCE_CHARS = 2048;

const INSTRUCTIONS = `eat-sleep-repeat : journal repas / sommeil de Denis (fuseau Europe/Amsterdam). Les règles détaillées sont dans la description de chaque outil.
- Jour = date locale ; heure sans décalage (2026-12-12T19:30) = heure locale. Nuit rattachée à la date du réveil (wake_date). Analyse : jour J contre nuit J -> J+1.
- Friction minimale : Denis envoie surtout des photos. Classer et estimer sans lui poser de question ; ne demander que ce qui change vraiment le résultat et ne se voit pas (ex. quantité d'une recette habituelle, portion entière ou partagée).
- Horodatage : 1) heure de la photo, visible ou fournie avec l'image -> time_source=photo ; 2) heure donnée dans le chat (« ce midi », « hier vers 22h ») -> time_source=chat ; 3) sinon ne pas inventer : laisser vide, le serveur met l'heure de réception.
- Repas : dès que Denis nomme un plat, search_recipes d'abord, puis log_meal.
- Médicaments et compléments : log_daily_factors avec add_intakes.
- Soirée (télé, lecture, jeux...) : log_activity. Acupression, massage, respiration, méditation, étirements, bain chaud... : log_practice. Sport : log_workout.
- Chaque matin : sync_google_health, puis log_night pour les scores lus sur l'application, et log_bipap (photo de l'écran).
- « Récap de journée », macros ou manques : get_nutrition, format dans sa description.
- sleep_score_estimated est une estimation du serveur, pas le score de Google : toujours le dire, ne jamais la recopier dans sleep_score.
- Autorisation Google à renouveler (get_missing_data, sync_google_health) : le dire à Denis avec la commande donnée.
- get_missing_data indique quoi demander à Denis.
- Les écritures renvoient l'enregistrement stocké avec son id. Une erreur indique le champ fautif et la valeur attendue : corriger et réessayer.`;

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

function ok(data: unknown): ToolResult {
  const text = typeof data === 'string' ? data : JSON.stringify(data);
  if (text.length > MAX_RESULT_CHARS) {
    return fail({
      title: 'Réponse trop volumineuse',
      status: 413,
      detail: `La réponse ferait ${text.length} caractères (max ${MAX_RESULT_CHARS}). Réduire la période, utiliser nutrients="best", ou paginer avec limit/cursor.`,
    });
  }
  return { content: [{ type: 'text', text }] };
}

function fail(problem: Record<string, unknown>): ToolResult {
  return { isError: true, content: [{ type: 'text', text: JSON.stringify(problem) }] };
}

/** Exécute un service et convertit toute erreur en résultat d'outil exploitable par le modèle. */
async function run(fn: () => Promise<unknown>): Promise<ToolResult> {
  try {
    return ok(await fn());
  } catch (err) {
    const appErr = toAppError(err);
    if (appErr.status >= 500) {
      console.error(JSON.stringify({ level: 'error', msg: 'mcp tool failure', err: (err as Error).message, stack: (err as Error).stack }));
    }
    return fail(appErr.toProblem());
  }
}

/** Nombre de lignes (au moins 1) qui tiennent dans le budget de caractères d'une réponse d'outil. */
export function fitRows<T>(rows: T[], size: (row: T) => number, budget = MAX_RESULT_CHARS - 5_000): number {
  let used = 0;
  let n = 0;
  for (const r of rows) {
    used += size(r);
    if (used > budget && n > 0) break;
    n++;
  }
  return n;
}

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const CREATE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
const UPSERT = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false } as const;
const DELETE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false } as const;

const IdInput = z.strictObject({ id: z.number().int().positive() });

export function buildMcpServer(actor: string): McpServer {
  const server = new McpServer({ name: 'eat-sleep-repeat', version: SERVER_VERSION }, { instructions: INSTRUCTIONS });
  const ctx = (action: string): Ctx => ({ actor, channel: 'mcp', action });

  // Repas ----------------------------------------------------------------------
  server.registerTool(
    'log_meal',
    {
      title: 'Enregistrer un repas',
      description:
        "Enregistre un repas, une collation ou un goûter (meal_type snack). Choisir meal_type sans demander. Mettre deviation=true et remplir deviation_types pour ce qui sort des habitudes (plat hors recettes habituelles, recette modifiée, restaurant, gâteau, grignotage). Plat habituel (banana bread, dahl...) : Denis en a donné la recette exacte ; la chercher avec search_recipes et passer recipe_id + servings_eaten, sans réestimer les nutriments : ils sont calculés depuis la recette. Demander le nombre de portions (ex. 2 tranches) s'il n'est pas clair. Recette introuvable : demander si c'est une nouvelle recette habituelle ; si oui, demander ingrédients, quantités et nombre de portions, puis save_recipe avant log_meal. Confiance : A = pesé, B = recette connue et portion estimée, C = photo seule (fourchettes ouvertes, min < max). Hors recette, estimer chaque nutriment en fourchette {min, max, best} ; plus l'entrée est détaillée, plus la fourchette est étroite. Estimer tous les nutriments possibles, vitamines, minéraux et alcohol_g (boisson alcoolisée) compris, pas seulement les macros : un nutriment absent reste « non estimé » dans get_nutrition. Ne laisser vide que ce qui est impossible à estimer. Renvoie le repas stocké avec son id.",
      inputSchema: MealCreate,
      annotations: CREATE,
    },
    (args) => run(() => createMeal(ctx('log_meal'), args)),
  );
  server.registerTool(
    'update_meal',
    {
      title: 'Modifier un repas',
      description:
        "Modifie un repas existant : seuls les champs de changes sont modifiés. Changer recipe_id ou servings_eaten sans fournir nutrients recalcule les nutriments depuis la recette. Renvoie le repas stocké.",
      inputSchema: z.strictObject({ id: z.number().int().positive(), changes: MealPatch }),
      annotations: UPSERT,
    },
    (args) => run(() => updateMeal(ctx('update_meal'), args.id, args.changes)),
  );
  server.registerTool(
    'delete_meal',
    {
      title: 'Supprimer un repas',
      description: 'Supprime un repas (suppression logique, récupérable en base). Renvoie {id, deleted: true}.',
      inputSchema: IdInput,
      annotations: DELETE,
    },
    (args) => run(() => deleteMeal(ctx('delete_meal'), args.id)),
  );
  server.registerTool(
    'list_meals',
    {
      title: 'Lister les repas',
      description:
        "Liste les repas d'un jour (day) ou d'une période (from, to), triés par heure. Paginé : si next_cursor n'est pas null, rappeler avec cursor = next_cursor.",
      inputSchema: MealListQuery,
      annotations: READ,
    },
    (args) => run(() => listMeals({ limit: 50, ...args })),
  );

  // Recettes ---------------------------------------------------------------------
  server.registerTool(
    'save_recipe',
    {
      title: 'Enregistrer une recette',
      description:
        "Crée une recette habituelle de Denis (batch de servings portions) avec ses ingrédients exacts et ses nutriments PAR PORTION en fourchettes, calculés depuis les ingrédients. Choisir une portion naturelle (une tranche de banana bread, un bol de dahl) et la décrire dans description. Ajouter en aliases les noms que Denis emploie. Vérifier d'abord avec search_recipes qu'elle n'existe pas. Renvoie la recette stockée avec son id.",
      inputSchema: RecipeCreate,
      annotations: CREATE,
    },
    (args) => run(() => createRecipe(ctx('save_recipe'), args)),
  );
  server.registerTool(
    'update_recipe',
    {
      title: 'Modifier une recette',
      description: 'Modifie une recette : seuls les champs de changes sont modifiés. Les repas déjà enregistrés ne sont pas recalculés. Renvoie la recette stockée.',
      inputSchema: z.strictObject({ id: z.number().int().positive(), changes: RecipePatch }),
      annotations: UPSERT,
    },
    (args) => run(() => updateRecipe(ctx('update_recipe'), args.id, args.changes)),
  );
  server.registerTool(
    'search_recipes',
    {
      title: 'Chercher une recette',
      description: 'Cherche des recettes par mots (nom, alias, tags, description), sans tenir compte des accents ni de la casse. Tous les mots doivent apparaître.',
      inputSchema: RecipeSearch,
      annotations: READ,
    },
    (args) => run(() => searchRecipes(args)),
  );
  server.registerTool(
    'get_recipe',
    {
      title: 'Lire une recette',
      description: 'Renvoie une recette complète (ingrédients, nutriments par portion).',
      inputSchema: IdInput,
      annotations: READ,
    },
    (args) => run(() => getRecipe(args.id)),
  );

  // Nuit, BiPAP, sport, facteurs ---------------------------------------------------
  server.registerTool(
    'log_night',
    {
      title: 'Enregistrer une nuit',
      description:
        "Enregistre ou complète la nuit qui se termine le jour wake_date (nuit du 12 au 13 : wake_date = 13) : score d'aptitude, score de sommeil, stades, VFC et entropie, FC, SpO2, respiration, température, éveils. Upsert partiel : seuls les champs envoyés sont modifiés, null vide un champ. Chaque matin, relever le panel complet (captures de l'application Google Health ou connecteur) : readiness_score, sleep_score affiché, coucher et lever, durée, minutes léger / profond / paradoxal / éveil, temps au lit, VFC (hrv_ms), FC au repos et pendant le sommeil, SpO2, fréquence respiratoire, variation de température, réveils complets de 5 min ou plus (full_awakenings). Le serveur importe déjà l'essentiel de Google Health ; les deux scores ne viennent que de l'application. hrv_entropy et awake_count ne sont pas affichés dans l'application (API seulement) : ne pas les chercher sur une capture ni les deviner. Ne remplir que ce qui est lisible ou fourni, ne rien estimer. Bonne nuit = readiness_score > 70. Renvoie la nuit stockée, avec sleep_score_estimated (sleep_score@1), calculé par le serveur si les stades, hrv_entropy et awake_count sont connus : c'est une estimation, à présenter comme telle, jamais à recopier dans sleep_score.",
      inputSchema: NightWithDate,
      annotations: UPSERT,
    },
    (args) => {
      const { wake_date, ...fields } = args;
      return run(() => upsertNight(ctx('log_night'), wake_date, fields));
    },
  );
  server.registerTool(
    'log_bipap',
    {
      title: 'Enregistrer une nuit BiPAP',
      description:
        "Enregistre ou complète les données BiPAP de la nuit qui se termine le jour wake_date. Source habituelle : photo de l'écran résumé de l'appareil prise le matin, donc wake_date = date de la photo. Ne remplir que les valeurs lisibles sur l'écran (durée d'utilisation convertie en minutes dans usage_min, IAH dans ahi, fuite, pression) ; mettre dans notes ce qui ne rentre dans aucun champ (ex. étanchéité du masque qualitative, score de l'appareil) et la marque/modèle si visible. Upsert partiel. Renvoie l'enregistrement stocké.",
      inputSchema: BipapWithDate,
      annotations: UPSERT,
    },
    (args) => {
      const { wake_date, ...fields } = args;
      return run(() => upsertBipap(ctx('log_bipap'), wake_date, fields));
    },
  );
  server.registerTool(
    'log_workout',
    {
      title: 'Enregistrer une séance de sport',
      description: 'Enregistre une séance de sport (heure de début, type, durée, intensité). Renvoie la séance stockée avec son id.',
      inputSchema: WorkoutCreate,
      annotations: CREATE,
    },
    (args) => run(() => createWorkout(ctx('log_workout'), args)),
  );
  server.registerTool(
    'update_workout',
    {
      title: 'Modifier une séance',
      description: 'Modifie une séance : seuls les champs de changes sont modifiés.',
      inputSchema: z.strictObject({ id: z.number().int().positive(), changes: WorkoutPatch }),
      annotations: UPSERT,
    },
    (args) => run(() => updateWorkout(ctx('update_workout'), args.id, args.changes)),
  );
  server.registerTool(
    'delete_workout',
    {
      title: 'Supprimer une séance',
      description: 'Supprime une séance (suppression logique).',
      inputSchema: IdInput,
      annotations: DELETE,
    },
    (args) => run(() => deleteWorkout(ctx('delete_workout'), args.id)),
  );
  server.registerTool(
    'log_activity',
    {
      title: 'Enregistrer une activité',
      description:
        "Enregistre une activité, surtout de la soirée (après 20h) : télé, téléphone, ordinateur, jeux vidéo, lecture, travail, discussion ou visite, ménage, sortie, musique ou podcast. Une entrée par activité ; déduire type et stimulation sans demander. « 20h30 série, 22h lecture, dodo 23h15 » = deux activités, et le coucher va dans log_night (bedtime). Fin ou durée si connues ; sinon l'activité est supposée durer jusqu'à la suivante ou au coucher. Les pratiques corporelles vont dans log_practice, le sport dans log_workout. Renvoie l'activité stockée avec son id.",
      inputSchema: ActivityCreate,
      annotations: CREATE,
    },
    (args) => run(() => createActivity(ctx('log_activity'), args)),
  );
  server.registerTool(
    'update_activity',
    {
      title: 'Modifier une activité',
      description: 'Modifie une activité : seuls les champs de changes sont modifiés.',
      inputSchema: z.strictObject({ id: z.number().int().positive(), changes: ActivityPatch }),
      annotations: UPSERT,
    },
    (args) => run(() => updateActivity(ctx('update_activity'), args.id, args.changes)),
  );
  server.registerTool(
    'delete_activity',
    {
      title: 'Supprimer une activité',
      description: 'Supprime une activité (suppression logique).',
      inputSchema: IdInput,
      annotations: DELETE,
    },
    (args) => run(() => deleteActivity(ctx('delete_activity'), args.id)),
  );
  server.registerTool(
    'log_practice',
    {
      title: 'Enregistrer une pratique corporelle',
      description:
        "Enregistre une pratique corporelle : acupression (points dans zones, ex. HT7 Shen Men), auto-massage, respiration, méditation, étirements, yoga, chaleur (bain chaud), froid (douche froide)... Une entrée par pratique. Déduire le type et les zones de ce que dit Denis sans lui demander ; durée seulement si connue. Une pratique faite pendant la nuit (réveil nocturne) est rattachée à cette nuit d'après son heure : mettre l'heure réelle. Renvoie la pratique stockée avec son id.",
      inputSchema: PracticeCreate,
      annotations: CREATE,
    },
    (args) => run(() => createPractice(ctx('log_practice'), args)),
  );
  server.registerTool(
    'update_practice',
    {
      title: 'Modifier une pratique',
      description: 'Modifie une pratique corporelle : seuls les champs de changes sont modifiés.',
      inputSchema: z.strictObject({ id: z.number().int().positive(), changes: PracticePatch }),
      annotations: UPSERT,
    },
    (args) => run(() => updatePractice(ctx('update_practice'), args.id, args.changes)),
  );
  server.registerTool(
    'delete_practice',
    {
      title: 'Supprimer une pratique',
      description: 'Supprime une pratique corporelle (suppression logique).',
      inputSchema: IdInput,
      annotations: DELETE,
    },
    (args) => run(() => deletePractice(ctx('delete_practice'), args.id)),
  );
  server.registerTool(
    'log_daily_factors',
    {
      title: 'Enregistrer les facteurs du jour',
      description:
        "Enregistre ou complète les facteurs d'un jour (caféine, congestion nasale, stress, humeur, écrans, température de la chambre, lumière du jour, pas, podcast pendant la marche, médicaments et compléments). Upsert partiel : seuls les champs envoyés changent, null vide un champ. Pour les prises : add_intakes AJOUTE à la liste du jour (à préférer), intakes REMPLACE toute la liste. Pour chaque prise, kind = medication ou supplement. walk_podcast vaut false par défaut ; ne mettre true que si Denis le dit. Renvoie la ligne stockée.",
      inputSchema: FactorsWithDay,
      annotations: UPSERT,
    },
    (args) => {
      const { day, ...fields } = args;
      return run(() => upsertFactors(ctx('log_daily_factors'), day, fields));
    },
  );

  // Lecture et analyse ------------------------------------------------------------------
  server.registerTool(
    'get_day',
    {
      title: 'Vue complète d\'un jour',
      description:
        "Renvoie tout le jour J : repas, totaux nutritionnels (somme des min, max, best), facteurs, sport, pratiques corporelles (et celles de la nuit), activités et résumé de la soirée (20h -> coucher), nuit suivante (J -> J+1), BiPAP, lune, délai dernier repas - coucher, part du dîner. Inclut aussi la nuit précédente (night_before).",
      inputSchema: z.strictObject({ day: Day }),
      annotations: READ,
    },
    (args) => run(() => getDay(args.day)),
  );
  server.registerTool(
    'get_nutrition',
    {
      title: 'Bilan nutritionnel du jour',
      description:
        "Macros, vitamines et minéraux mangés un jour, avec cible et % journalier (protéines : 1 g par kg de poids). À utiliser quand Denis demande ce qu'il a mangé, ses macros ou ce qui lui manque. Répondre par : 1) un tableau Markdown Nutriment | Mangé | Cible | % du jour (macros, puis minéraux et vitamines, puis limits, où dépasser 100 % est défavorable), avec « au moins » devant les lignes partial ; 2) un court texte de 2 à 4 phrases : ce qui a manqué et 2 ou 3 aliments concrets à ajouter. Ne citer comme manque que gaps (certain=false : manque probable). not_estimated = inconnu, jamais un manque : le dire en une phrase. meals_not_logged non vide ou in_progress=true : bilan partiel, le dire en premier, demander si ces repas ont été sautés ou oubliés, et parler de « reste à couvrir », pas de manque. energy_basis = origine de la cible de kcal : measured = dépense réelle de la montre ce jour-là, measured_avg = moyenne des 14 derniers jours, estimated = formule (le préciser). Si profile_missing n'est pas vide, demander ces valeurs puis set_profile. RÉCAP DE JOURNÉE (« récap de journée », « récap du jour », aujourd'hui sauf autre jour précisé) : appeler aussi get_day et répondre dans cet ordre : 1) Repas : une ligne par repas (heure, aliments en bref, kcal), saisies d'un même repas regroupées, puis total du jour ; 2) Médication puis compléments (factors.intakes : nom, dose ; ne pas donner d'heure si time_source=received, c'est l'heure de saisie) ; si la liste est vide, dire « rien d'enregistré », pas « rien pris » ; 3) le même tableau, limité aux macros et aux vitamines, puis le court texte, qui signale aussi les minéraux bas et les limites dépassées (over_limit). Les quantités et % ne comptent que les aliments, jamais les compléments : pour un nutriment dont la dose figure dans intakes, ajouter sur sa ligne « avec compléments : quantité (%) » (vitamine D : 40 UI = 1 µg), et ne pas le citer comme manque si la cible est alors atteinte.",
      inputSchema: z.strictObject({ day: Day }),
      annotations: READ,
    },
    (args) => run(() => getNutrition(args.day)),
  );
  server.registerTool(
    'set_profile',
    {
      title: 'Mettre à jour le profil',
      description: 'Enregistre poids, taille, année de naissance, sexe ou cible de kcal de Denis, qui servent aux cibles de get_nutrition. Seuls les champs envoyés changent, null vide un champ. Uniquement des valeurs données par Denis.',
      inputSchema: ProfileFields,
      annotations: UPSERT,
    },
    (args) => run(() => setProfile(ctx('set_profile'), args)),
  );
  server.registerTool(
    'sync_google_health',
    {
      title: 'Synchroniser Google Health',
      description:
        "Relit les dernières nuits dans Google Health et complète les nuits : coucher, lever, stades, éveils, VFC et entropie, FC au repos, SpO2, respiration, température ; lit aussi les calories dépensées par jour (calories.status=not_authorized : autorisation à refaire). Ne touche jamais au score d'aptitude ni au score de sommeil affiché (à relever sur l'application). Le serveur le fait aussi automatiquement ; l'appeler le matin avant de relever le panel. Erreur 409 = autorisation Google à renouveler : le dire à Denis avec la commande indiquée.",
      inputSchema: GoogleSyncInput,
      annotations: UPSERT,
    },
    (args) => run(() => syncGoogleHealth(ctx('sync_google_health'), args)),
  );
  server.registerTool(
    'get_google_health_status',
    {
      title: 'État de l\'import Google Health',
      description: "Dit si l'import Google Health est configuré et autorisé, la dernière synchronisation réussie et la dernière erreur.",
      inputSchema: z.strictObject({}),
      annotations: READ,
    },
    () => run(() => getGoogleStatus()),
  );
  server.registerTool(
    'get_missing_data',
    {
      title: 'Données manquantes',
      description: "Liste, pour chaque jour d'une période, les données et champs manquants (repas, dîner, facteurs clés, nuit suivante, score d'aptitude, score de sommeil, stades, BiPAP), pour savoir quoi demander.",
      inputSchema: RangeOnly,
      annotations: READ,
    },
    (args) => run(() => getMissingData(args)),
  );
  server.registerTool(
    'export_daily',
    {
      title: 'Export journalier',
      description: `Une ligne par jour J : repas, totaux, sport, facteurs du jour J, nuit J -> J+1 (préfixe night_), BiPAP (préfixe bipap_), lune, délais calculés. Au plus ${MCP_EXPORT_MAX_DAYS} jours par appel, moins si la réponse dépasse la taille maximale (nutrients=range est environ deux fois plus lourd) : si next_from n'est pas null, rappeler avec from = next_from. format csv = plus compact.`,
      inputSchema: z
        .strictObject({
          from: Day,
          to: Day,
          format: z.enum(['json', 'csv']).optional().describe('json (défaut) ou csv (plus compact)'),
          nutrients: NutrientDetail.optional().describe('best (défaut) ou range'),
        })
        .refine((q) => q.from <= q.to, { message: 'from doit être <= to', path: ['to'] }),
      annotations: READ,
    },
    (args) =>
      run(async () => {
        const detail = args.nutrients ?? 'best';
        const last = daysBetween(args.from, args.to) + 1 > MCP_EXPORT_MAX_DAYS ? addDays(args.from, MCP_EXPORT_MAX_DAYS - 1) : args.to;
        const nextFrom = last < args.to ? addDays(last, 1) : null;
        const all = await buildDailyRows(args.from, last, detail);
        const n = fitRows(all, args.format === 'csv' ? (r) => rowsToCsv([r], detail).split('\n')[1]!.length + 1 : (r) => JSON.stringify(r).length + 1);
        const rows = all.slice(0, n);
        const to = String(rows[rows.length - 1]!.day);
        const next = to < args.to ? addDays(to, 1) : null;
        const page = { from: args.from, to, next_from: next ?? nextFrom, truncated_to_fit: n < all.length };
        if (args.format === 'csv') return { ...page, csv: rowsToCsv(rows, detail) };
        return { ...page, rows };
      }),
  );
  server.registerTool(
    'get_correlations',
    {
      title: 'Corrélations',
      description:
        "Corrélations de Spearman entre chaque variable du jour J et une mesure de la nuit J -> J+1 (défaut readiness_score), avec n et intervalle de confiance à 95 %. Refuse de conclure si n < 20. Ce sont des associations, pas des causes.",
      inputSchema: CorrelationQuery,
      annotations: READ,
    },
    (args) => run(() => getCorrelations(args)),
  );
  server.registerTool(
    'get_summary',
    {
      title: 'Résumé',
      description: "Résumé d'une période : jours complets, bonnes nuits (readiness > 70) et mauvaises, nuits sans score, champs manquants les plus fréquents.",
      inputSchema: RangeOnly,
      annotations: READ,
    },
    (args) => run(() => getSummary(args)),
  );

  return server;
}

export const TOOL_NAMES = [
  'log_meal', 'update_meal', 'delete_meal', 'list_meals',
  'save_recipe', 'update_recipe', 'search_recipes', 'get_recipe',
  'log_night', 'log_bipap', 'log_workout', 'update_workout', 'delete_workout', 'log_daily_factors',
  'log_practice', 'update_practice', 'delete_practice',
  'log_activity', 'update_activity', 'delete_activity',
  'get_day', 'get_missing_data', 'export_daily', 'get_correlations', 'get_summary',
  'get_nutrition', 'set_profile',
  'sync_google_health', 'get_google_health_status',
] as const;
