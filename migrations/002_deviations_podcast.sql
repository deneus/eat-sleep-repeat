-- Écarts (avec types classés par Claude), podcast pendant la marche.

-- Écart par rapport aux habitudes : plat hors des recettes habituelles, recette modifiée,
-- restaurant, gâteau, grignotage...
ALTER TABLE meals ADD COLUMN deviation boolean NOT NULL DEFAULT false;

-- Types d'écart, classés par Claude d'après la photo (Denis n'a rien à classer).
ALTER TABLE meals ADD COLUMN deviation_types text[] NOT NULL DEFAULT '{}'
  CHECK (deviation_types <@ ARRAY['sweet','alcohol','rich','salty_processed','spicy','eating_out','grazing']::text[]);

-- Podcast écouté pendant la marche du jour. Par défaut : non.
ALTER TABLE daily_factors ADD COLUMN walk_podcast boolean NOT NULL DEFAULT false;
