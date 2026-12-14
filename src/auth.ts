import { createHash, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { AppError } from './errors.js';

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest();

/**
 * Vérificateur de jetons Bearer statiques. Plusieurs jetons peuvent être valides
 * en même temps (rotation : ajouter le nouveau, migrer, retirer l'ancien).
 * La comparaison se fait sur les empreintes SHA-256, en temps constant.
 * Point d'extension unique si l'on passe un jour à OAuth.
 */
export class TokenVerifier {
  private readonly digests: Buffer[];

  constructor(
    tokens: string[],
    private readonly prefix: string,
  ) {
    this.digests = tokens.map(sha256);
  }

  /** Renvoie l'identité (préfixe + 8 premiers caractères de l'empreinte) ou null. */
  verify(token: string | undefined): string | null {
    if (!token) return null;
    const d = sha256(token);
    let match = false;
    for (const known of this.digests) {
      if (timingSafeEqual(known, d)) match = true;
    }
    return match ? `${this.prefix}:${d.toString('hex').slice(0, 8)}` : null;
  }
}

export function bearerFrom(req: Request): string | undefined {
  const h = req.headers.authorization;
  if (!h) return undefined;
  const m = /^Bearer\s+(\S+)\s*$/i.exec(h);
  return m?.[1];
}

declare module 'express-serve-static-core' {
  interface Request {
    actor?: string;
  }
}

/** Middleware : 401 problem+json si le jeton est absent ou invalide. */
export function requireBearer(verifier: TokenVerifier, realm: string) {
  return (req: Request, res: Response, next: NextFunction) => {
    const actor = verifier.verify(bearerFrom(req));
    if (!actor) {
      res.setHeader('WWW-Authenticate', `Bearer realm="${realm}"`);
      const err = new AppError(401, 'Non authentifié', 'Jeton Bearer absent ou invalide.');
      res.status(401).type('application/problem+json').json(err.toProblem(req.originalUrl));
      return;
    }
    req.actor = actor;
    next();
  };
}
