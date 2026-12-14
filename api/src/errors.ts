import { z } from 'zod';

export interface FieldError {
  /** Chemin du champ fautif, ex. "nutrients.protein_g.min". */
  field: string;
  message: string;
  /** Valeur ou forme attendue, quand on la connaît. */
  expected?: string;
}

/** Erreur applicative sérialisée en application/problem+json (RFC 9457). */
export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly title: string,
    public readonly detail?: string,
    public readonly errors?: FieldError[],
  ) {
    super(detail ?? title);
  }

  toProblem(instance?: string): Record<string, unknown> {
    return {
      type: 'about:blank',
      title: this.title,
      status: this.status,
      ...(this.detail ? { detail: this.detail } : {}),
      ...(this.errors?.length ? { errors: this.errors } : {}),
      ...(instance ? { instance } : {}),
    };
  }
}

export const notFound = (entity: string, id: string | number) =>
  new AppError(404, 'Introuvable', `${entity} ${id} introuvable (ou supprimé).`);

export const badRequest = (detail: string, errors?: FieldError[]) =>
  new AppError(422, 'Données invalides', detail, errors);

function expectedFor(issue: z.core.$ZodIssue): string | undefined {
  switch (issue.code) {
    case 'invalid_type':
      return issue.expected;
    case 'invalid_value':
      return issue.values.map((v) => JSON.stringify(v)).join(' | ');
    case 'too_small':
      return `${issue.inclusive === false ? '>' : '>='} ${String(issue.minimum)}`;
    case 'too_big':
      return `${issue.inclusive === false ? '<' : '<='} ${String(issue.maximum)}`;
    case 'invalid_format':
      return issue.format;
    default:
      return undefined;
  }
}

export function fromZodError(err: z.ZodError): AppError {
  const errors: FieldError[] = [];
  for (const issue of err.issues) {
    const field = issue.path.map(String).join('.') || '(racine)';
    if (issue.code === 'unrecognized_keys') {
      for (const key of issue.keys) {
        errors.push({
          field: field === '(racine)' ? key : `${field}.${key}`,
          message: 'Champ non reconnu',
          expected: 'supprimer ce champ (voir le schéma de l\'outil pour les champs autorisés)',
        });
      }
      continue;
    }
    const expected = expectedFor(issue);
    errors.push({ field, message: issue.message, ...(expected ? { expected } : {}) });
  }
  return new AppError(
    422,
    'Données invalides',
    `${errors.length} erreur(s) de validation. Corriger les champs listés puis réessayer.`,
    errors,
  );
}

interface PgError {
  code?: string;
  constraint?: string;
  detail?: string;
  column?: string;
}

/** Traduit les erreurs PostgreSQL courantes en erreurs exploitables par un modèle. */
export function fromPgError(err: unknown): AppError | null {
  const e = err as PgError;
  if (!e || typeof e.code !== 'string') return null;
  switch (e.code) {
    case '23505':
      if (e.constraint === 'recipes_name_active_uq') {
        return new AppError(409, 'Conflit', 'Une recette porte déjà ce nom. Utiliser update_recipe ou choisir un autre nom.', [
          { field: 'name', message: 'Nom déjà utilisé' },
        ]);
      }
      if (e.constraint === 'workouts_source_started_uq') {
        return new AppError(409, 'Conflit', 'Une séance de même source existe déjà à cette heure exacte.', [
          { field: 'started_at', message: 'Doublon (source, started_at)' },
        ]);
      }
      return new AppError(409, 'Conflit', e.detail ?? 'Doublon');
    case '23503':
      return new AppError(422, 'Données invalides', 'Référence inexistante.', [
        { field: 'recipe_id', message: e.detail ?? 'Recette inexistante' },
      ]);
    case '23514':
      return new AppError(422, 'Données invalides', `Contrainte non respectée : ${e.constraint ?? 'inconnue'}.`);
    case '22P02':
    case '22007':
    case '22008':
      return new AppError(422, 'Données invalides', e.detail ?? 'Valeur mal formée');
    default:
      return null;
  }
}

export function toAppError(err: unknown): AppError {
  if (err instanceof AppError) return err;
  if (err instanceof z.ZodError) return fromZodError(err);
  const pgErr = fromPgError(err);
  if (pgErr) return pgErr;
  return new AppError(500, 'Erreur interne', 'Erreur inattendue côté serveur.');
}
