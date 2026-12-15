-- Profil de Denis (une seule ligne, id = 1) : sert aux cibles du bilan nutritionnel.
-- Chaque valeur est facultative ; sans elle, les cibles qui en dépendent restent vides.
CREATE TABLE profile (
  id                  smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  weight_kg           numeric(5,2) CHECK (weight_kg BETWEEN 30 AND 300),
  height_cm           numeric(4,1) CHECK (height_cm BETWEEN 100 AND 250),
  birth_year          smallint CHECK (birth_year BETWEEN 1900 AND 2100),
  sex                 text CHECK (sex IN ('male', 'female')),
  -- Choisi par Denis ; prioritaire sur l'estimation par le poids, la taille et l'âge.
  energy_target_kcal  integer CHECK (energy_target_kcal BETWEEN 800 AND 6000),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  deleted_at          timestamptz
);
CREATE TRIGGER profile_updated_at BEFORE UPDATE ON profile FOR EACH ROW EXECUTE FUNCTION set_updated_at();
