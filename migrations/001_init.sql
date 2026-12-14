-- Schéma initial du journal repas / sommeil.
-- Conventions : heures en timestamptz, "jour" = date locale (fuseau APP_TIMEZONE),
-- suppression logique via deleted_at, created_at / updated_at partout.

CREATE EXTENSION IF NOT EXISTS unaccent;

-- unaccent() n'est pas IMMUTABLE : on l'enveloppe pour pouvoir l'utiliser dans un index.
CREATE OR REPLACE FUNCTION f_unaccent(text) RETURNS text
  LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT
  AS $$ SELECT public.unaccent('public.unaccent', $1) $$;

CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;

-- Recettes de référence ------------------------------------------------------
CREATE TABLE recipes (
  id                    bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name                  text NOT NULL CHECK (length(trim(name)) > 0),
  aliases               text[] NOT NULL DEFAULT '{}',
  description           text,
  servings              numeric(7,2) NOT NULL DEFAULT 1 CHECK (servings > 0),
  serving_weight_g      numeric(8,1) CHECK (serving_weight_g > 0),
  ingredients           jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(ingredients) = 'array'),
  nutrients_per_serving jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(nutrients_per_serving) = 'object'),
  confidence            char(1) NOT NULL CHECK (confidence IN ('A','B','C')),
  tags                  text[] NOT NULL DEFAULT '{}',
  notes                 text,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  deleted_at            timestamptz
);
CREATE UNIQUE INDEX recipes_name_active_uq ON recipes (lower(f_unaccent(name))) WHERE deleted_at IS NULL;
CREATE TRIGGER recipes_updated_at BEFORE UPDATE ON recipes FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Repas et collations -----------------------------------------------------------
CREATE TABLE meals (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  eaten_at       timestamptz NOT NULL,
  day            date NOT NULL,
  meal_type      text NOT NULL CHECK (meal_type IN ('breakfast','lunch','dinner','snack')),
  recipe_id      bigint REFERENCES recipes(id),
  servings_eaten numeric(6,2) CHECK (servings_eaten > 0),
  description    text NOT NULL,
  input_detail   text NOT NULL CHECK (input_detail IN ('photo_only','photo_plus_notes','recipe','weighed')),
  nutrients      jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(nutrients) = 'object'),
  confidence     char(1) NOT NULL CHECK (confidence IN ('A','B','C')),
  photo_ref      text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  deleted_at     timestamptz
);
CREATE INDEX meals_day_idx ON meals (day) WHERE deleted_at IS NULL;
CREATE INDEX meals_eaten_at_idx ON meals (eaten_at, id) WHERE deleted_at IS NULL;
CREATE TRIGGER meals_updated_at BEFORE UPDATE ON meals FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Nuits (rattachées à la date du réveil) ----------------------------------------
CREATE TABLE nights (
  id                  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  wake_date           date NOT NULL UNIQUE,
  bedtime             timestamptz,
  wake_time           timestamptz,
  sleep_duration_min  integer CHECK (sleep_duration_min BETWEEN 0 AND 1440),
  readiness_score     smallint CHECK (readiness_score BETWEEN 0 AND 100),
  sleep_score         smallint CHECK (sleep_score BETWEEN 0 AND 100),
  deep_min            integer CHECK (deep_min BETWEEN 0 AND 1440),
  rem_min             integer CHECK (rem_min BETWEEN 0 AND 1440),
  light_min           integer CHECK (light_min BETWEEN 0 AND 1440),
  awake_min           integer CHECK (awake_min BETWEEN 0 AND 1440),
  resting_hr          numeric(5,1) CHECK (resting_hr > 0),
  hrv_ms              numeric(6,1) CHECK (hrv_ms >= 0),
  hr_sleep_avg        numeric(5,1) CHECK (hr_sleep_avg > 0),
  spo2_avg            numeric(4,1) CHECK (spo2_avg BETWEEN 50 AND 100),
  skin_temp_delta     numeric(4,2),
  external_awakenings integer CHECK (external_awakenings >= 0),
  notes               text,
  source              text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','import_health','import_fitbit')),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  deleted_at          timestamptz,
  CHECK (bedtime IS NULL OR wake_time IS NULL OR bedtime < wake_time)
);
CREATE TRIGGER nights_updated_at BEFORE UPDATE ON nights FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Nuits BiPAP -------------------------------------------------------------------
CREATE TABLE bipap_nights (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  wake_date    date NOT NULL UNIQUE,
  usage_min    integer CHECK (usage_min BETWEEN 0 AND 1440),
  ahi          numeric(5,2) CHECK (ahi >= 0),
  leak_avg     numeric(6,2) CHECK (leak_avg >= 0),
  leak_p95     numeric(6,2) CHECK (leak_p95 >= 0),
  pressure_avg numeric(5,2) CHECK (pressure_avg >= 0),
  events       jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(events) = 'object'),
  source       text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','import_oscar','import_cloud','import_csv')),
  notes        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz
);
CREATE TRIGGER bipap_nights_updated_at BEFORE UPDATE ON bipap_nights FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Séances de sport ----------------------------------------------------------------
CREATE TABLE workouts (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  started_at   timestamptz NOT NULL,
  day          date NOT NULL,
  type         text NOT NULL CHECK (length(trim(type)) > 0),
  duration_min integer NOT NULL CHECK (duration_min BETWEEN 1 AND 1440),
  intensity    text NOT NULL CHECK (intensity IN ('low','moderate','high')),
  avg_hr       numeric(5,1) CHECK (avg_hr > 0),
  calories     numeric(7,1) CHECK (calories >= 0),
  notes        text,
  source       text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','import_health','import_fitbit')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  -- Clé naturelle : rejouer un import ne crée pas de doublon.
  CONSTRAINT workouts_source_started_uq UNIQUE (source, started_at)
);
CREATE INDEX workouts_day_idx ON workouts (day) WHERE deleted_at IS NULL;
CREATE TRIGGER workouts_updated_at BEFORE UPDATE ON workouts FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Facteurs journaliers -----------------------------------------------------------
CREATE TABLE daily_factors (
  id                       bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  day                      date NOT NULL UNIQUE,
  last_caffeine_at         timestamptz,
  caffeine_total_mg        numeric(7,1) CHECK (caffeine_total_mg >= 0),
  nasal_congestion_evening smallint CHECK (nasal_congestion_evening BETWEEN 0 AND 3),
  stress_evening           smallint CHECK (stress_evening BETWEEN 0 AND 3),
  mood_evening             smallint CHECK (mood_evening BETWEEN 0 AND 3),
  screens_late             boolean,
  last_screen_at           timestamptz,
  bedroom_temp_c           numeric(4,1) CHECK (bedroom_temp_c BETWEEN -10 AND 45),
  daylight_min             integer CHECK (daylight_min BETWEEN 0 AND 1440),
  steps                    integer CHECK (steps >= 0),
  intakes                  jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(intakes) = 'array'),
  notes                    text,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  deleted_at               timestamptz
);
CREATE TRIGGER daily_factors_updated_at BEFORE UPDATE ON daily_factors FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Journal d'audit de toutes les écritures ------------------------------------------
CREATE TABLE audit_log (
  id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at        timestamptz NOT NULL DEFAULT now(),
  actor     text NOT NULL,
  channel   text NOT NULL CHECK (channel IN ('api','mcp','script')),
  action    text NOT NULL,
  entity    text NOT NULL,
  entity_id text,
  payload   jsonb
);
CREATE INDEX audit_log_at_idx ON audit_log (at);
