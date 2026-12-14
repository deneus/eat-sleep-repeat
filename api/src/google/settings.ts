/**
 * Réglages de l'import Google Health, fixés au démarrage (comme le fuseau horaire).
 * Absents (null) : le module est inerte, aucune requête vers Google, aucun minuteur.
 */
export interface GoogleSettings {
  clientId: string;
  clientSecret: string;
  /** Clé AES-256 (32 octets) qui chiffre les jetons en base. */
  tokenKey: Buffer;
  redirectUri: string;
  apiBaseUrl: string;
  tokenUrl: string;
  authUrl: string;
  /** Nombre de nuits relues à chaque synchronisation (rattrapage). */
  syncDays: number;
  /** Intervalle du minuteur en minutes ; 0 = pas de synchronisation automatique. */
  syncIntervalMin: number;
}

/** Lecture seule : sommeil, et mesures (VFC, FC au repos, SpO2, respiration, température). */
export const GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/googlehealth.sleep.readonly',
  'https://www.googleapis.com/auth/googlehealth.health_metrics_and_measurements.readonly',
] as const;

let settings: GoogleSettings | null = null;

export function configureGoogle(s: GoogleSettings | null): void {
  settings = s;
}

export function getGoogleSettings(): GoogleSettings | null {
  return settings;
}
