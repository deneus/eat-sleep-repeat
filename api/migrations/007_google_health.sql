-- Import direct depuis l'API Google Health : une seule autorisation (ligne id = 1).
-- Les jetons sont chiffrés par l'application (AES-256-GCM, clé GOOGLE_TOKEN_KEY hors base) :
-- une copie de la base ou d'une sauvegarde ne suffit pas à lire les données Google.
CREATE TABLE google_auth (
  id                   smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  refresh_token_enc    text,
  access_token_enc     text,
  access_expires_at    timestamptz,
  scope                text,
  -- ok : synchronisation possible ; reauth_required : Google a refusé le jeton (révoqué ou expiré),
  -- il faut relancer l'autorisation ; error : dernière synchronisation en échec pour une autre raison.
  status               text NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'reauth_required', 'error')),
  last_error           text,
  authorized_at        timestamptz,
  last_sync_at         timestamptz,
  last_sync_ok_at      timestamptz,
  last_sync_nights     integer,
  updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER google_auth_updated_at BEFORE UPDATE ON google_auth FOR EACH ROW EXECUTE FUNCTION set_updated_at();
