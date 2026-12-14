-- Chaque donnée stockée porte un horodatage et sa provenance :
--   photo    = heure de prise de la photo (visible sur l'image ou dans ses métadonnées)
--   chat     = heure indiquée par Denis dans la conversation
--   received = heure de réception par le serveur, faute de mieux
--   import   = heure lue dans un fichier importé

-- Événements (repas, sport, pratiques) : l'heure de l'événement est l'horodatage.
ALTER TABLE meals ADD COLUMN time_source text NOT NULL DEFAULT 'chat' CHECK (time_source IN ('photo','chat','received','import'));
ALTER TABLE workouts ADD COLUMN time_source text NOT NULL DEFAULT 'chat' CHECK (time_source IN ('photo','chat','received','import'));
ALTER TABLE practices ADD COLUMN time_source text NOT NULL DEFAULT 'chat' CHECK (time_source IN ('photo','chat','received','import'));

-- Données par date, complétées en plusieurs fois : horodatage de la dernière saisie,
-- et horodatage de chaque champ ({"champ": {"at": "...", "source": "..."}}).
ALTER TABLE nights
  ADD COLUMN recorded_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN time_source text NOT NULL DEFAULT 'received' CHECK (time_source IN ('photo','chat','received','import')),
  ADD COLUMN field_times jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(field_times) = 'object');
ALTER TABLE bipap_nights
  ADD COLUMN recorded_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN time_source text NOT NULL DEFAULT 'received' CHECK (time_source IN ('photo','chat','received','import')),
  ADD COLUMN field_times jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(field_times) = 'object');
ALTER TABLE daily_factors
  ADD COLUMN recorded_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN time_source text NOT NULL DEFAULT 'received' CHECK (time_source IN ('photo','chat','received','import')),
  ADD COLUMN field_times jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(field_times) = 'object');
