-- Calories dépensées par jour (total-calories de Google Health, montre portée), pour la cible d'énergie
-- du bilan nutritionnel. Table à part de daily_factors : une ligne importée ne doit pas faire passer
-- pour saisis les facteurs d'un jour.
-- fetched_at : une valeur lue pendant le jour lui-même est partielle (la journée n'est pas finie).
CREATE TABLE daily_energy (
  day          date PRIMARY KEY,
  burned_kcal  numeric(7,1) NOT NULL CHECK (burned_kcal > 0 AND burned_kcal <= 20000),
  fetched_at   timestamptz NOT NULL DEFAULT now()
);
