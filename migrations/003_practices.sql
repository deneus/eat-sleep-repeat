-- Pratiques corporelles : acupression, auto-massage, respiration, méditation, étirements...
CREATE TABLE practices (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  done_at      timestamptz NOT NULL,
  day          date NOT NULL,
  type         text NOT NULL CHECK (type IN (
                 'acupressure','self_massage','breathing','meditation','stretching','yoga','heat','cold','other')),
  duration_min integer CHECK (duration_min BETWEEN 1 AND 600),
  -- Points d'acupression ou zones massées, ex. {"HT7 Shen Men","nuque"}.
  zones        text[] NOT NULL DEFAULT '{}',
  description  text,
  notes        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz
);
CREATE INDEX practices_day_idx ON practices (day) WHERE deleted_at IS NULL;
CREATE TRIGGER practices_updated_at BEFORE UPDATE ON practices FOR EACH ROW EXECUTE FUNCTION set_updated_at();
