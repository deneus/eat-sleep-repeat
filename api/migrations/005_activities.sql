-- Activités (surtout celles de la soirée, après 20h) : écrans, lecture, travail, sorties...
CREATE TABLE activities (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  started_at   timestamptz NOT NULL,
  day          date NOT NULL,
  ended_at     timestamptz,
  duration_min integer CHECK (duration_min BETWEEN 1 AND 1440),
  type         text NOT NULL CHECK (type IN (
                 'tv','phone','computer','video_games','reading','work','social','chores','outing','music_podcast','other')),
  -- Stimulation estimée par Claude : low (calme), moderate, high (excitant, stressant, intense).
  stimulation  text CHECK (stimulation IN ('low','moderate','high')),
  description  text,
  notes        text,
  time_source  text NOT NULL DEFAULT 'chat' CHECK (time_source IN ('photo','chat','received','import')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  CHECK (ended_at IS NULL OR ended_at > started_at)
);
CREATE INDEX activities_day_idx ON activities (day) WHERE deleted_at IS NULL;
CREATE TRIGGER activities_updated_at BEFORE UPDATE ON activities FOR EACH ROW EXECUTE FUNCTION set_updated_at();
