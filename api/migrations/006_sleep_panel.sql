-- Panel sommeil complet, et score de sommeil estimé (méthode sleep_score@1).
--
-- readiness_score (score d'aptitude) et sleep_score (score affiché par l'application Google Health)
-- existent déjà depuis 001 : ce sont des valeurs relevées, jamais calculées ici.
--
-- Nouvelles mesures de la nuit :
--   hrv_entropy      entropie de la variabilité cardiaque (dailyHeartRateVariability.entropy) de la
--                    date du réveil ; valeur calculée par Google, livrée avec la VFC quotidienne
--   awake_count      nombre de périodes AWAKE du résumé des stades (stagesSummary AWAKE count),
--                    brèves comprises ; ce n'est PAS le nombre de réveils complets (>= 5 min)
--   full_awakenings  réveils complets : périodes d'éveil de 5 minutes ou plus
--   time_in_bed_min  temps passé au lit (du coucher au lever)
--   respiratory_rate fréquence respiratoire pendant le sommeil (respirations / min)

ALTER TABLE nights
  ADD COLUMN hrv_entropy      numeric(5,3) CHECK (hrv_entropy >= 0 AND hrv_entropy <= 10),
  ADD COLUMN awake_count      smallint CHECK (awake_count BETWEEN 0 AND 200),
  ADD COLUMN full_awakenings  smallint CHECK (full_awakenings BETWEEN 0 AND 100),
  ADD COLUMN time_in_bed_min  integer CHECK (time_in_bed_min BETWEEN 0 AND 1440),
  ADD COLUMN respiratory_rate numeric(4,1) CHECK (respiratory_rate > 0 AND respiratory_rate <= 60);

-- Score de sommeil estimé, méthode sleep_score@1 (reverse-engineerée dans Personal-GoogleHealth,
-- internal/rollup/sleepscore.go, docs/sleep-score-formula.md) :
--
--   50 * min(1, endormi / 511)
--   + 44.8830973328586
--   + 16.99374567545675 * (profond + paradoxal) / endormi
--   - 4.947506834105859 * hrv_entropy
--   - 1.1039960486395302 * awake_count
--   borné à 0..100
--
-- endormi = léger + profond + paradoxal (jamais sleep_duration_min, qui peut compter l'éveil).
-- Une nuit à qui il manque une entrée n'a AUCUN score (NULL), jamais un score partiel : les tests
-- IS NOT NULL sont indispensables, car LEAST / GREATEST ignorent les NULL et transformeraient une
-- entrée absente en 0 ou 100.
-- Colonne générée : jamais saisie, recalculée à chaque écriture d'une des entrées.
-- Changer la formule = une nouvelle colonne (sleep_score@2), pas une modification de celle-ci.
ALTER TABLE nights ADD COLUMN sleep_score_estimated numeric(5,2) GENERATED ALWAYS AS (
  CASE
    WHEN light_min IS NOT NULL AND deep_min IS NOT NULL AND rem_min IS NOT NULL
     AND hrv_entropy IS NOT NULL AND awake_count IS NOT NULL
     AND light_min + deep_min + rem_min > 0
    THEN LEAST(100, GREATEST(0,
           50 * LEAST(1, (light_min + deep_min + rem_min)::numeric / 511)
           + 44.8830973328586
           + 16.99374567545675 * (deep_min + rem_min)::numeric / (light_min + deep_min + rem_min)
           - 4.947506834105859 * hrv_entropy
           - 1.1039960486395302 * awake_count))
  END
) STORED;

COMMENT ON COLUMN nights.sleep_score_estimated IS
  'sleep_score@1 : estimation de cette application, pas le score Google (voir migrations/006_sleep_panel.sql). RMSE de généralisation 1.23 point sur 41 nuits (scores 74 à 88).';
COMMENT ON COLUMN nights.sleep_score IS 'Score de sommeil relevé dans l''application Google Health (valeur observée).';
COMMENT ON COLUMN nights.readiness_score IS 'Score d''aptitude relevé dans l''application Google Health (valeur observée). Bonne nuit = > 70.';
