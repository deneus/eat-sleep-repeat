import { Body, Illumination, MoonPhase } from 'astronomy-engine';
import { addDays, startOfLocalDay } from './time.js';

export interface MoonInfo {
  /** Phase 0-1 : 0 = nouvelle lune, 0.25 = premier quartier, 0.5 = pleine lune, 0.75 = dernier quartier. */
  moon_phase: number;
  /** Fraction éclairée du disque, 0-1. */
  moon_illumination: number;
}

/**
 * Lune de la nuit qui suit le jour J : calculée à minuit local entre J et J+1,
 * c'est-à-dire au milieu de la nuit analysée.
 */
export function moonForNightAfter(day: string): MoonInfo {
  const instant = startOfLocalDay(addDays(day, 1)).toJSDate();
  const phaseDeg = MoonPhase(instant);
  const illum = Illumination(Body.Moon, instant);
  return {
    moon_phase: Math.round((phaseDeg / 360) * 1000) / 1000,
    moon_illumination: Math.round(illum.phase_fraction * 1000) / 1000,
  };
}
