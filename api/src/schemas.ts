import { z } from 'zod';

z.config(z.locales.fr());

// ---------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------

export const Timestamp = z
  .iso.datetime({ offset: true, local: true })
  .describe(
    "Horodatage ISO 8601. Avec décalage (2026-12-12T19:30:00+01:00) = instant exact ; sans décalage (2026-12-12T19:30) = heure locale Europe/Amsterdam.",
  );

export const Day = z.iso.date().describe('Date locale YYYY-MM-DD');

export const TimeSourceInput = z
  .enum(['photo', 'chat'])
  .describe("Provenance de l'heure : photo = heure de prise de la photo (visible sur l'image ou dans ses métadonnées) ; chat = heure donnée par Denis. Sans heure, le serveur prend l'heure de réception (received)");

/** Horodatage de la saisie pour les données par date (nuit, BiPAP, facteurs). */
const recordedFields = {
  recorded_at: Timestamp.optional().describe("Heure de la photo si connue, sinon l'heure donnée dans le chat ; absente = heure de réception"),
  time_source: TimeSourceInput.optional(),
};

export const Id = z.coerce.number().int().positive();

export const Confidence = z
  .enum(['A', 'B', 'C'])
  .describe('A = recette pesée ; B = recette connue, portion estimée ; C = photo seule (fourchettes larges, min différent de max)');

export const Score03 = z.number().int().min(0).max(3);

// ---------------------------------------------------------------------------
// Nutriments : chaque valeur est une fourchette {min, max, best}
// ---------------------------------------------------------------------------

export const NUTRIENT_GROUPS = {
  macros: ['energy_kcal', 'protein_g', 'carbs_g', 'sugars_g', 'fiber_g', 'fat_g', 'saturated_fat_g', 'omega3_g', 'omega6_g'],
  indicators: ['glycemic_load', 'caffeine_mg', 'alcohol_g', 'tryptophan_mg', 'sodium_mg'],
  minerals: ['magnesium_mg', 'calcium_mg', 'potassium_mg', 'iron_mg', 'zinc_mg', 'selenium_ug', 'iodine_ug'],
  vitamins: [
    'vit_a_ug', 'vit_b1_mg', 'vit_b2_mg', 'vit_b3_mg', 'vit_b6_mg', 'vit_b9_ug',
    'vit_b12_ug', 'vit_c_mg', 'vit_d_ug', 'vit_e_mg', 'vit_k_ug',
  ],
} as const;

/** Liste extensible : ajouter une clé ici suffit (validation, totaux, export, corrélations). */
export const NUTRIENT_KEYS = [
  ...NUTRIENT_GROUPS.macros,
  ...NUTRIENT_GROUPS.indicators,
  ...NUTRIENT_GROUPS.minerals,
  ...NUTRIENT_GROUPS.vitamins,
] as const;
export type NutrientKey = (typeof NUTRIENT_KEYS)[number];

export const NutrientRange = z
  .strictObject({
    min: z.number().nonnegative(),
    max: z.number().nonnegative(),
    best: z.number().nonnegative().describe('Meilleure estimation'),
  })
  .refine((r) => r.min <= r.best && r.best <= r.max, { message: 'Il faut min <= best <= max' });
export type NutrientRange = z.infer<typeof NutrientRange>;

export const Nutrients = z
  .strictObject(
    Object.fromEntries(NUTRIENT_KEYS.map((k) => [k, NutrientRange.optional()])) as Record<
      NutrientKey,
      z.ZodOptional<typeof NutrientRange>
    >,
  )
  .describe('Nutriments en fourchettes {min, max, best}. Clés autorisées uniquement (unités dans le nom de la clé).');
export type Nutrients = Partial<Record<NutrientKey, NutrientRange>>;

/** Règle : une entrée de confiance C a toujours min différent de max (sauf valeur nulle 0/0/0). */
function checkConfidenceC(
  nutrients: Nutrients | undefined | null,
  confidence: string | undefined | null,
  ctx: z.RefinementCtx,
  path: string,
) {
  if (confidence !== 'C' || !nutrients) return;
  for (const [key, r] of Object.entries(nutrients)) {
    if (r && r.max > 0 && r.min === r.max) {
      ctx.addIssue({
        code: 'custom',
        path: [path, key],
        message: 'Confiance C (photo seule) : la fourchette doit être ouverte (min < max)',
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Recettes
// ---------------------------------------------------------------------------

export const Ingredient = z.strictObject({
  name: z.string().min(1),
  quantity: z.number().positive().optional(),
  unit: z.string().min(1).optional().describe('ex. g, ml, cs (cuillère à soupe), pièce'),
  weight_g: z.number().nonnegative().optional(),
});

const recipeFields = {
  name: z.string().trim().min(1).max(200),
  aliases: z.array(z.string().trim().min(1)).max(50),
  description: z.string().max(5000).nullable(),
  servings: z.number().positive().describe('Nombre de portions du batch'),
  serving_weight_g: z.number().positive().nullable(),
  ingredients: z.array(Ingredient).max(200),
  nutrients_per_serving: Nutrients,
  confidence: Confidence,
  tags: z.array(z.string().trim().min(1)).max(50).describe('ex. vegan, sans gluten, mijoté'),
  notes: z.string().max(5000).nullable(),
};

export const RecipeCreate = z
  .strictObject({
    name: recipeFields.name,
    aliases: recipeFields.aliases.optional(),
    description: recipeFields.description.optional(),
    servings: recipeFields.servings.optional().describe('Nombre de portions du batch (défaut 1)'),
    serving_weight_g: recipeFields.serving_weight_g.optional(),
    ingredients: recipeFields.ingredients.optional(),
    nutrients_per_serving: recipeFields.nutrients_per_serving,
    confidence: recipeFields.confidence,
    tags: recipeFields.tags.optional(),
    notes: recipeFields.notes.optional(),
  })
  .superRefine((r, ctx) => checkConfidenceC(r.nutrients_per_serving, r.confidence, ctx, 'nutrients_per_serving'));
export type RecipeCreate = z.infer<typeof RecipeCreate>;

export const RecipePatch = z
  .strictObject({
    name: recipeFields.name.optional(),
    aliases: recipeFields.aliases.optional(),
    description: recipeFields.description.optional(),
    servings: recipeFields.servings.optional(),
    serving_weight_g: recipeFields.serving_weight_g.optional(),
    ingredients: recipeFields.ingredients.optional(),
    nutrients_per_serving: recipeFields.nutrients_per_serving.optional(),
    confidence: recipeFields.confidence.optional(),
    tags: recipeFields.tags.optional(),
    notes: recipeFields.notes.optional(),
  })
  .superRefine((r, ctx) => checkConfidenceC(r.nutrients_per_serving, r.confidence, ctx, 'nutrients_per_serving'));
export type RecipePatch = z.infer<typeof RecipePatch>;

// ---------------------------------------------------------------------------
// Repas
// ---------------------------------------------------------------------------

export const MealType = z.enum(['breakfast', 'lunch', 'dinner', 'snack']);
export const InputDetail = z
  .enum(['photo_only', 'photo_plus_notes', 'recipe', 'weighed'])
  .describe('photo_only, photo_plus_notes, recipe (recette connue), weighed (pesé)');

/** Types d'écart, classés par Claude d'après la photo et la description. */
export const DEVIATION_TYPES = ['sweet', 'alcohol', 'rich', 'salty_processed', 'spicy', 'eating_out', 'grazing'] as const;
export const DeviationTypes = z
  .array(z.enum(DEVIATION_TYPES))
  .max(7)
  .describe(
    "Types d'écart, à déduire soi-même de la photo sans rien demander à Denis (plusieurs possibles) : sweet = sucré (gâteau, dessert, bonbons) ; alcohol = boisson alcoolisée ; rich = gras ou copieux (frites, fromage fondu, grosse portion) ; salty_processed = salé ou industriel (chips, charcuterie, plat préparé) ; spicy = épicé ; eating_out = restaurant ou traiteur ; grazing = grignotage hors repas. Non vide => deviation=true automatiquement.",
  );

const Deviation = z
  .boolean()
  .describe('true si ce repas est un écart par rapport aux habitudes : plat hors des recettes habituelles, recette modifiée, restaurant, gâteau, grignotage. Défaut false');

export const MealCreate = z
  .strictObject({
    eaten_at: Timestamp.optional().describe("Heure du repas : heure de la photo si connue, sinon l'heure donnée dans le chat ; absente = heure de réception"),
    time_source: TimeSourceInput.optional(),
    meal_type: MealType,
    recipe_id: z.number().int().positive().optional().describe('Recette de référence, si le repas en est une portion'),
    servings_eaten: z.number().positive().optional().describe('Portions de la recette mangées (défaut 1), ex. 1.5'),
    description: z.string().trim().min(1).max(5000).describe('Ce qui a été vu sur la photo et précisé par Denis'),
    input_detail: InputDetail,
    nutrients: Nutrients.optional().describe(
      'Obligatoire sans recipe_id. Avec recipe_id et sans nutrients : calcul automatique (nutriments de la recette x servings_eaten).',
    ),
    confidence: Confidence.optional().describe('Obligatoire si nutrients est fourni'),
    photo_ref: z.string().max(2000).optional(),
    deviation: Deviation.optional(),
    deviation_types: DeviationTypes.optional(),
  })
  .superRefine((m, ctx) => {
    if (m.recipe_id === undefined && m.nutrients === undefined) {
      ctx.addIssue({ code: 'custom', path: ['nutrients'], message: 'Obligatoire quand recipe_id est absent' });
    }
    if (m.nutrients !== undefined && m.confidence === undefined) {
      ctx.addIssue({ code: 'custom', path: ['confidence'], message: 'Obligatoire quand nutrients est fourni' });
    }
    if (m.servings_eaten !== undefined && m.recipe_id === undefined) {
      ctx.addIssue({ code: 'custom', path: ['servings_eaten'], message: 'N\'a de sens qu\'avec recipe_id' });
    }
    checkConfidenceC(m.nutrients, m.confidence, ctx, 'nutrients');
  });
export type MealCreate = z.infer<typeof MealCreate>;

export const MealPatch = z
  .strictObject({
    eaten_at: Timestamp.optional(),
    time_source: TimeSourceInput.optional(),
    meal_type: MealType.optional(),
    recipe_id: z.number().int().positive().nullable().optional(),
    servings_eaten: z.number().positive().nullable().optional(),
    description: z.string().trim().min(1).max(5000).optional(),
    input_detail: InputDetail.optional(),
    nutrients: Nutrients.optional(),
    confidence: Confidence.optional(),
    photo_ref: z.string().max(2000).nullable().optional(),
    deviation: Deviation.optional(),
    deviation_types: DeviationTypes.optional(),
  })
  .superRefine((m, ctx) => checkConfidenceC(m.nutrients, m.confidence, ctx, 'nutrients'));
export type MealPatch = z.infer<typeof MealPatch>;

// ---------------------------------------------------------------------------
// Nuits (upsert partiel par wake_date)
// ---------------------------------------------------------------------------

const int = (min: number, max: number) => z.number().int().min(min).max(max);

export const NightSource = z.enum(['manual', 'import_health', 'import_fitbit']);

export const NightFields = z.strictObject({
  bedtime: Timestamp.nullable().optional().describe('Heure du coucher (souvent la veille au soir)'),
  wake_time: Timestamp.nullable().optional().describe('Heure du réveil, le jour wake_date'),
  sleep_duration_min: int(0, 1440).nullable().optional(),
  readiness_score: int(0, 100).nullable().optional().describe('Score d\'aptitude affiché par Google Health (ex-Fitbit), relevé chaque matin. Bonne nuit = score > 70'),
  sleep_score: int(0, 100).nullable().optional().describe('Score de sommeil affiché par Google Health (valeur observée). Ne jamais y mettre sleep_score_estimated, calculé par le serveur'),
  deep_min: int(0, 1440).nullable().optional(),
  rem_min: int(0, 1440).nullable().optional(),
  light_min: int(0, 1440).nullable().optional(),
  awake_min: int(0, 1440).nullable().optional(),
  resting_hr: z.number().positive().max(250).nullable().optional(),
  hrv_ms: z.number().nonnegative().max(500).nullable().optional(),
  hr_sleep_avg: z.number().positive().max(250).nullable().optional(),
  spo2_avg: z.number().min(50).max(100).nullable().optional(),
  skin_temp_delta: z.number().min(-10).max(10).nullable().optional(),
  respiratory_rate: z.number().positive().max(60).nullable().optional().describe('Fréquence respiratoire pendant le sommeil (respirations/min)'),
  time_in_bed_min: int(0, 1440).nullable().optional().describe('Temps passé au lit, du coucher au lever (minutes)'),
  hrv_entropy: z.number().min(0).max(10).nullable().optional().describe("Entropie de la VFC de la date du réveil (Google Health API : dailyHeartRateVariability.entropy, ~2.3 à 2.8). Entrée du score estimé ; ne jamais mettre 0 faute de valeur"),
  awake_count: int(0, 200).nullable().optional().describe("Nombre de périodes d'éveil du résumé des stades (AWAKE count, éveils brefs compris). Entrée du score estimé. Différent de full_awakenings"),
  full_awakenings: int(0, 100).nullable().optional().describe("Réveils complets : périodes d'éveil de 5 minutes ou plus (indicateur de qualité de Google Health)"),
  external_awakenings: int(0, 100).nullable().optional().describe('Réveils de cause externe (bruit, enfant...)'),
  notes: z.string().max(5000).nullable().optional(),
  source: NightSource.optional(),
  ...recordedFields,
});
export type NightFields = z.infer<typeof NightFields>;

export const NightWithDate = NightFields.extend({ wake_date: Day.describe('Date du réveil (la nuit du 12 au 13 a wake_date = 13)') });

// ---------------------------------------------------------------------------
// BiPAP (upsert partiel par wake_date)
// ---------------------------------------------------------------------------

export const BipapSource = z.enum(['manual', 'import_oscar', 'import_cloud', 'import_csv']);

export const BipapFields = z.strictObject({
  usage_min: int(0, 1440).nullable().optional(),
  ahi: z.number().nonnegative().max(200).nullable().optional().describe('Index d\'apnées-hypopnées (événements/heure)'),
  leak_avg: z.number().nonnegative().nullable().optional().describe('Fuite moyenne (L/min)'),
  leak_p95: z.number().nonnegative().nullable().optional().describe('Fuite au 95e centile (L/min)'),
  pressure_avg: z.number().nonnegative().max(40).nullable().optional().describe('Pression moyenne (cmH2O)'),
  events: z.record(z.string().min(1), z.number()).optional().describe('Compteurs d\'événements, ex. {"obstructive": 3, "hypopnea": 5}'),
  notes: z.string().max(5000).nullable().optional(),
  source: BipapSource.optional(),
  ...recordedFields,
});
export type BipapFields = z.infer<typeof BipapFields>;

export const BipapWithDate = BipapFields.extend({ wake_date: Day });

// ---------------------------------------------------------------------------
// Sport
// ---------------------------------------------------------------------------

export const Intensity = z.enum(['low', 'moderate', 'high']);
export const WorkoutSource = z.enum(['manual', 'import_health', 'import_fitbit']);

export const WorkoutCreate = z.strictObject({
  started_at: Timestamp.optional().describe("Début de la séance : heure de la photo si connue, sinon l'heure donnée dans le chat ; absente = heure de réception"),
  time_source: TimeSourceInput.optional(),
  type: z.string().trim().min(1).max(100).describe('ex. course, vélo, musculation, marche, natation'),
  duration_min: int(1, 1440),
  intensity: Intensity,
  avg_hr: z.number().positive().max(250).optional(),
  calories: z.number().nonnegative().max(20000).optional(),
  notes: z.string().max(5000).optional(),
  source: WorkoutSource.optional(),
});
export type WorkoutCreate = z.infer<typeof WorkoutCreate>;

export const WorkoutPatch = z.strictObject({
  started_at: Timestamp.optional(),
  time_source: TimeSourceInput.optional(),
  type: z.string().trim().min(1).max(100).optional(),
  duration_min: int(1, 1440).optional(),
  intensity: Intensity.optional(),
  avg_hr: z.number().positive().max(250).nullable().optional(),
  calories: z.number().nonnegative().max(20000).nullable().optional(),
  notes: z.string().max(5000).nullable().optional(),
});
export type WorkoutPatch = z.infer<typeof WorkoutPatch>;

// ---------------------------------------------------------------------------
// Pratiques corporelles
// ---------------------------------------------------------------------------

export const PRACTICE_TYPES = [
  'acupressure', 'self_massage', 'breathing', 'meditation', 'stretching', 'yoga', 'heat', 'cold', 'other',
] as const;
export const PracticeType = z
  .enum(PRACTICE_TYPES)
  .describe(
    "À déduire de ce que dit Denis : acupressure = acupression ; self_massage = auto-massage (balle, rouleau, mains) ; breathing = exercice de respiration (cohérence cardiaque...) ; meditation ; stretching = étirements ; yoga ; heat = chaleur (bain chaud, bouillotte, sauna) ; cold = froid (douche froide) ; other = autre pratique du même genre",
  );

export const PracticeCreate = z.strictObject({
  done_at: Timestamp.optional().describe("Début de la pratique : heure de la photo si connue, sinon l'heure donnée dans le chat (réveil nocturne : heure réelle) ; absente = heure de réception"),
  time_source: TimeSourceInput.optional(),
  type: PracticeType,
  duration_min: int(1, 600).optional().describe('Durée en minutes, si connue'),
  zones: z.array(z.string().trim().min(1).max(100)).max(30).optional().describe('Points d\'acupression ou zones massées, ex. ["HT7 Shen Men", "nuque"]'),
  description: z.string().max(2000).optional().describe('Ce que Denis a fait, en quelques mots'),
  notes: z.string().max(5000).optional().describe('Ressenti, effet perçu'),
});
export type PracticeCreate = z.infer<typeof PracticeCreate>;

export const PracticePatch = z.strictObject({
  done_at: Timestamp.optional(),
  time_source: TimeSourceInput.optional(),
  type: PracticeType.optional(),
  duration_min: int(1, 600).nullable().optional(),
  zones: z.array(z.string().trim().min(1).max(100)).max(30).optional(),
  description: z.string().max(2000).nullable().optional(),
  notes: z.string().max(5000).nullable().optional(),
});
export type PracticePatch = z.infer<typeof PracticePatch>;

// ---------------------------------------------------------------------------
// Activités (soirée surtout)
// ---------------------------------------------------------------------------

export const ACTIVITY_TYPES = [
  'tv', 'phone', 'computer', 'video_games', 'reading', 'work', 'social', 'chores', 'outing', 'music_podcast', 'other',
] as const;
/** Types comptés comme temps d'écran. */
export const SCREEN_TYPES = ['tv', 'phone', 'computer', 'video_games'] as const;

export const ActivityType = z
  .enum(ACTIVITY_TYPES)
  .describe(
    "À déduire de ce que dit Denis : tv = télé, série, film ; phone = téléphone (réseaux, messages, vidéos) ; computer = ordinateur hors travail ; video_games ; reading = lecture papier ou liseuse ; work = travail (y compris sur écran) ; social = discussion, visite, appel ; chores = ménage, cuisine, rangement ; outing = sortie (resto, ciné, amis) ; music_podcast = musique ou podcast sans écran ; other. Les pratiques corporelles (acupression, bain chaud...) vont dans log_practice, le sport dans log_workout.",
  );

export const Stimulation = z
  .enum(['low', 'moderate', 'high'])
  .describe('Stimulation estimée sans demander : low = calme (lecture tranquille) ; moderate ; high = excitant, stressant ou intense (thriller, jeu compétitif, dispute, travail sous pression)');

const activityFields = {
  started_at: Timestamp.optional().describe("Début : heure de la photo si connue, sinon l'heure donnée dans le chat ; absente = heure de réception"),
  time_source: TimeSourceInput.optional(),
  ended_at: Timestamp.optional().describe("Fin, si connue. Sinon duration_min ; sans l'un ni l'autre, l'activité est supposée durer jusqu'à la suivante ou au coucher"),
  duration_min: int(1, 1440).optional(),
  type: ActivityType,
  stimulation: Stimulation.optional(),
  description: z.string().max(2000).optional().describe('ex. "série policière", "roman"'),
  notes: z.string().max(5000).optional(),
};

export const ActivityCreate = z.strictObject(activityFields);
export type ActivityCreate = z.infer<typeof ActivityCreate>;

export const ActivityPatch = z.strictObject({
  started_at: Timestamp.optional(),
  time_source: TimeSourceInput.optional(),
  ended_at: Timestamp.nullable().optional(),
  duration_min: int(1, 1440).nullable().optional(),
  type: ActivityType.optional(),
  stimulation: Stimulation.nullable().optional(),
  description: z.string().max(2000).nullable().optional(),
  notes: z.string().max(5000).nullable().optional(),
});
export type ActivityPatch = z.infer<typeof ActivityPatch>;

// ---------------------------------------------------------------------------
// Facteurs journaliers (upsert partiel : seuls les champs envoyés changent)
// ---------------------------------------------------------------------------

export const Intake = z.strictObject({
  name: z.string().trim().min(1).max(200),
  kind: z.enum(['medication', 'supplement']).optional().describe('medication (médicament) ou supplement (complément)'),
  taken_at: Timestamp.optional().describe("Heure de la prise ; absente = horodatage de la saisie"),
  time_source: TimeSourceInput.optional(),
  dose: z.string().max(100).optional().describe('ex. "300 mg", "1 comprimé"'),
});

export const FactorsFields = z.strictObject({
  last_caffeine_at: Timestamp.nullable().optional(),
  caffeine_total_mg: z.number().nonnegative().max(5000).nullable().optional(),
  nasal_congestion_evening: Score03.nullable().optional().describe('0 = nez dégagé ... 3 = très bouché'),
  stress_evening: Score03.nullable().optional().describe('0 = aucun stress ... 3 = stress fort'),
  mood_evening: Score03.nullable().optional().describe('0 = très mauvaise humeur ... 3 = très bonne humeur'),
  screens_late: z.boolean().nullable().optional().describe('Écrans dans l\'heure avant le coucher'),
  last_screen_at: Timestamp.nullable().optional(),
  bedroom_temp_c: z.number().min(-10).max(45).nullable().optional(),
  daylight_min: int(0, 1440).nullable().optional().describe('Minutes passées à la lumière du jour'),
  steps: int(0, 200000).nullable().optional(),
  intakes: z.array(Intake).max(50).optional().describe('Médicaments et compléments ; REMPLACE toute la liste du jour'),
  add_intakes: z
    .array(Intake)
    .max(50)
    .optional()
    .describe('Médicaments et compléments à AJOUTER à la liste du jour (à préférer pour une prise signalée en cours de journée)'),
  walk_podcast: z.boolean().optional().describe('true si Denis a écouté un podcast pendant sa marche du jour. Défaut false'),
  notes: z.string().max(5000).nullable().optional(),
  ...recordedFields,
});
export type FactorsFields = z.infer<typeof FactorsFields>;

export const FactorsWithDay = FactorsFields.extend({ day: Day });

// ---------------------------------------------------------------------------
// Requêtes
// ---------------------------------------------------------------------------

export const Pagination = z.strictObject({
  cursor: z.string().max(500).optional().describe('Curseur renvoyé par la page précédente (next_cursor)'),
  limit: z.coerce.number().int().min(1).max(200).optional().describe('Taille de page (défaut 50, max 200)'),
});

export const DateRange = z
  .strictObject({ from: Day, to: Day })
  .refine((r) => r.from <= r.to, { message: 'from doit être <= to', path: ['to'] });
