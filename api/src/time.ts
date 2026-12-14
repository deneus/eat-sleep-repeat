import { DateTime, IANAZone } from 'luxon';

/**
 * Fuseau de référence. Un "jour" est toujours une date locale dans ce fuseau.
 * Modifiable au démarrage via APP_TIMEZONE (setTimezone).
 */
let TZ = 'Europe/Amsterdam';

export function setTimezone(tz: string): void {
  if (!IANAZone.isValidZone(tz)) throw new Error(`Fuseau horaire inconnu : ${tz}`);
  TZ = tz;
}

export function getTimezone(): string {
  return TZ;
}

/**
 * Interprète un horodatage ISO 8601. Avec décalage (Z, +01:00) : instant exact.
 * Sans décalage ("2026-12-12T19:30") : heure locale du fuseau de référence.
 * Heure inexistante (passage à l'heure d'été) : Luxon avance d'une heure.
 * Heure ambiguë (passage à l'heure d'hiver) : Luxon retient la première occurrence.
 */
export function parseTimestamp(input: string): DateTime {
  const dt = DateTime.fromISO(input, { zone: TZ, setZone: false });
  if (!dt.isValid) throw new Error(`Horodatage invalide : ${input}`);
  return dt.setZone(TZ);
}

/** Normalise un horodatage saisi en chaîne ISO avec décalage explicite (pour PostgreSQL). */
export function normalizeTimestamp(input: string): string {
  return parseTimestamp(input).toISO({ suppressMilliseconds: true })!;
}

/** Date locale (YYYY-MM-DD) d'un instant. */
export function localDay(input: string | DateTime | Date): string {
  const dt =
    typeof input === 'string'
      ? parseTimestamp(input)
      : input instanceof Date
        ? DateTime.fromJSDate(input, { zone: TZ })
        : input.setZone(TZ);
  return dt.toISODate()!;
}

/** Ajoute n jours calendaires à une date (YYYY-MM-DD). Jamais +24 h : indépendant des changements d'heure. */
export function addDays(day: string, n: number): string {
  const dt = DateTime.fromISO(day, { zone: 'UTC' });
  if (!dt.isValid) throw new Error(`Date invalide : ${day}`);
  return dt.plus({ days: n }).toISODate()!;
}

/** Liste des dates de from à to inclus. */
export function dayRange(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

export function daysBetween(from: string, to: string): number {
  const a = DateTime.fromISO(from, { zone: 'UTC' });
  const b = DateTime.fromISO(to, { zone: 'UTC' });
  return Math.round(b.diff(a, 'days').days);
}

/** Début (00:00 locale) d'une date. */
export function startOfLocalDay(day: string): DateTime {
  return DateTime.fromISO(day, { zone: TZ }).startOf('day');
}

/** Aujourd'hui (date locale). */
export function today(): string {
  return DateTime.now().setZone(TZ).toISODate()!;
}

/**
 * Convertit la sortie texte d'un timestamptz PostgreSQL (session en UTC,
 * ex. "2026-12-12 18:30:00+00") en ISO 8601 dans le fuseau de référence.
 */
export function pgTimestampToIso(value: string): string {
  const iso = value.replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00');
  const dt = DateTime.fromISO(iso, { setZone: true });
  if (!dt.isValid) return value;
  return dt.setZone(TZ).toISO({ suppressMilliseconds: true })!;
}

export type TimeSource = 'photo' | 'chat' | 'received' | 'import';

/**
 * Horodatage d'une donnée : l'heure fournie (photo ou chat), sinon l'heure de réception par le serveur.
 */
export function resolveTime(given: string | undefined, source: 'photo' | 'chat' | undefined): { at: string; source: TimeSource } {
  if (given) return { at: normalizeTimestamp(given), source: source ?? 'chat' };
  return { at: DateTime.now().setZone(TZ).toISO({ suppressMilliseconds: true })!, source: 'received' };
}

export function minutesBetween(a: string, b: string): number {
  return Math.round(parseTimestamp(b).diff(parseTimestamp(a), 'minutes').minutes);
}
