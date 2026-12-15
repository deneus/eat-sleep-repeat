# eat-sleep-repeat

Journal repas / sommeil.

Backend auto-hébergé où Claude (depuis claude.ai) écrit et lit les repas, nutriments, nuits, sport, facteurs du jour et données BiPAP de Denis, pour chercher des corrélations entre alimentation et qualité de nuit.

- **API REST** `/api/v1` : source de vérité, utilisable par des scripts d'import.
- **Serveur MCP distant** `/mcp` (Streamable HTTP) : 29 outils pour claude.ai. Ajout du connecteur : voir [docs/CONNECTEUR.md](docs/CONNECTEUR.md).
- PostgreSQL 19, Node.js 26 LTS, TypeScript, SDK MCP officiel v2, sauvegardes quotidiennes chiffrées avec age. Le HTTPS est assuré par le nginx déjà installé sur l'hôte du VPS.

```
claude.ai ──HTTPS──> nginx (hôte, :443) ──> 127.0.0.1:8780  app (Node) ──> PostgreSQL
                      │                                      ├─ /api/v1  (Bearer API_TOKENS)
                      │                                      └─ /mcp     (Bearer MCP_TOKENS)
scripts d'import ─────┘                                      backup (pg_dump | age) -> ./backups
```

L'API et le serveur MCP tournent dans le même processus et partagent la même couche de services (`api/src/services`) : mêmes validations, même journal d'audit. Les outils MCP appellent ces services directement au lieu de repasser par HTTP (la spécification prévoyait des appels à l'API REST ; le résultat est identique, sans un aller-retour réseau ni un second jeton).

## Structure du dépôt

```
eat-sleep-repeat/
├── api/            Backend : API REST + serveur MCP (Node/TypeScript), migrations SQL, tests, scripts (démo, purge, import, OpenAPI), Dockerfile
├── mobile-app/     Application mobile (pas encore commencée)
├── web/            Site ou application web (pas encore commencé)
├── deploy/         Exploitation : vhost nginx (nginx/), image de sauvegarde (backup/), déploiement automatique (webhook/, host/)
├── docs/           Documentation : ajout du connecteur claude.ai (CONNECTEUR.md)
├── scripts/        Scripts du dépôt : tests dans Docker, test sauvegarde -> restauration
├── docker-compose.yml               Production (db, app, backup)
├── docker-compose.test.yml          Base et conteneur de tests
└── docker-compose.backup-test.yml   Test de bout en bout des sauvegardes
```

Les commandes `docker compose` et `sh scripts/...` se lancent depuis la racine. Les commandes `npm`/`npx` du backend se lancent dans `api/`. Une future application mobile ou web sera un client de l'API (`/api/v1`, jeton `API_TOKENS`), dans son propre dossier, avec son propre service dans `docker-compose.yml` si elle doit être servie par le VPS.

## Installation sur le VPS (Ubuntu)

Le VPS héberge déjà d'autres applications derrière un nginx installé sur l'hôte, qui possède les ports 80 et 443 et gère les certificats avec certbot. eat-sleep-repeat s'y branche comme les autres : l'app n'écoute que sur `127.0.0.1:8780`, nginx termine le TLS et relaie.

Prérequis : Docker Engine avec le plugin Compose, nginx et certbot sur l'hôte, un nom de domaine dont l'enregistrement A/AAAA pointe vers le VPS, le port 8780 libre (`ss -ltn | grep 8780` ne doit rien afficher).

Tout se fait en tant que `deploy-denis` (membre du groupe `docker`), sauf les commandes `sudo`.

**1. Cloner avec une clé de lecture propre à ce dépôt.** La clé finit dans `deploy/ssh/` (ignoré par git), où le récepteur du déploiement automatique la retrouve.

```sh
ssh-keygen -t ed25519 -N '' -C 'vps lecture eat-sleep-repeat' -f ~/.ssh/esr_deploy_key
cat ~/.ssh/esr_deploy_key.pub
#   -> GitHub : deneus/eat-sleep-repeat > Settings > Deploy keys > Add deploy key, SANS « Allow write access »
mkdir -p ~/application
GIT_SSH_COMMAND="ssh -i ~/.ssh/esr_deploy_key -o IdentitiesOnly=yes" \
  git clone git@github.com:deneus/eat-sleep-repeat.git ~/application/eat-sleep-repeat
cd ~/application/eat-sleep-repeat
REPO=$PWD

# La clé rejoint deploy/ssh/, avec les clés d'hôte de GitHub prises sur son API (pas un ssh-keyscan aveugle).
install -m 700 -d deploy/ssh
mv ~/.ssh/esr_deploy_key deploy/ssh/deploy_key
mv ~/.ssh/esr_deploy_key.pub deploy/ssh/deploy_key.pub
curl -fsS https://api.github.com/meta \
  | python3 -c 'import json,sys; [print("github.com", k) for k in json.load(sys.stdin)["ssh_keys"]]' \
  > deploy/ssh/known_hosts
chmod 600 deploy/ssh/deploy_key
git config core.sshCommand \
  "ssh -i $REPO/deploy/ssh/deploy_key -o IdentitiesOnly=yes -o UserKnownHostsFile=$REPO/deploy/ssh/known_hosts -o StrictHostKeyChecking=yes"
git fetch origin main      # doit passer avec la deploy key

cp .env.example .env
chmod 600 .env
```

Pas de bloc `Host github.com` dans `~/.ssh/config` : sur un utilisateur partagé, il ferait passer les autres dépôts par cette clé et casserait leurs `git pull`. `core.sshCommand` limite la clé à ce clone. Si le dossier a des ACL par défaut (un `+` dans `ls -la`), la clé peut sortir en 0644 et ssh la refuse : `setfacl -bR deploy/ssh; chmod 700 deploy/ssh; chmod 600 deploy/ssh/deploy_key`.

Déjà cloné avec la clé dans `~/.ssh/esr_deploy_key` : faire seulement le bloc à partir de `install -m 700 -d deploy/ssh`.

**2. Remplir `.env`** :

| Variable | Rôle | Génération |
|---|---|---|
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` | Base de données | `openssl rand -hex 32` pour le mot de passe |
| `API_TOKENS` | Jeton(s) Bearer de l'API REST, séparés par des virgules | `openssl rand -base64 48 \| tr -d '\n=+/'` |
| `MCP_TOKENS` | Jeton(s) Bearer du serveur MCP, différents de ceux de l'API | idem |
| `APP_TIMEZONE` | Fuseau qui définit un « jour » | `Europe/Amsterdam` |
| `RATE_LIMIT_PER_MIN` | Requêtes par minute et par IP | 300 |
| `AUTH_FAILURES_PER_15MIN` | Échecs d'authentification tolérés par IP | 20 |
| `BACKUP_AGE_RECIPIENT` | Clé **publique** age des sauvegardes | voir ci-dessous |
| `BACKUP_HOUR`, `BACKUP_RETENTION_DAYS`, `BACKUP_DIR` | Heure locale, rétention en jours, dossier hôte | 3, 30, `./backups` |

Clé de sauvegarde, **sur votre poste, pas sur le VPS** (`age` : `apt install age`, `brew install age` ou `winget install FiloSottile.age`) :

```sh
age-keygen -o journal-backup.key
# Public key: age1....   <- à mettre dans BACKUP_AGE_RECIPIENT
```

Garder `journal-backup.key` hors du VPS (gestionnaire de mots de passe + copie hors ligne). Sans elle, les sauvegardes sont illisibles : c'est voulu, un VPS compromis ne permet pas de lire l'historique.

**3. Démarrer** :

```sh
sudo install -d -o 70 -g 70 -m 700 backups   # uid 70 = postgres dans l'image de sauvegarde
docker compose up -d --build --wait
docker compose ps
curl -s http://127.0.0.1:8780/health         # {"status":"ok"}
```

**4. Brancher nginx.** Le vhost `deploy/nginx/eat-sleep-repeat.conf` ne relaie que `/health`, `/api/v1/` et `/mcp` (tout le reste : 404), coupe la mise en tampon pour les flux MCP, accepte des envois de 12 Mo (imports) et remplace `X-Forwarded-For` par l'adresse réelle du client (l'app s'en sert pour limiter le débit par IP).

```sh
DOMAINE=journal.example.org   # votre domaine
sed "s/DOMAINE/$DOMAINE/g" deploy/nginx/eat-sleep-repeat.conf | sudo tee /etc/nginx/sites-available/eat-sleep-repeat > /dev/null
sudo ln -s /etc/nginx/sites-available/eat-sleep-repeat /etc/nginx/sites-enabled/eat-sleep-repeat
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d "$DOMAINE"   # ajoute le bloc 443, le certificat et la redirection HTTP -> HTTPS
curl -s "https://$DOMAINE/health"    # {"status":"ok"}
```

nginx n'est pas géré par le dépôt : une modification de `deploy/nginx/eat-sleep-repeat.conf` se reporte à la main dans `/etc/nginx/sites-available/eat-sleep-repeat`. Ne pas relancer le `sed | tee` ci-dessus une fois certbot passé : il effacerait les lignes du certificat.

Les migrations s'appliquent au démarrage de `app`. Les données PostgreSQL sont dans le volume nommé `eat-sleep-repeat_pgdata` : elles survivent à `docker compose down`, à un `kill` et aux redémarrages. Ne jamais lancer `docker compose down -v` (supprime les volumes).

Mise à jour manuelle : `git pull && docker compose up -d --build`. Une fois le déploiement automatique en place, un push sur `main` suffit, et `touch .deploy-rebuild-requested` relance une reconstruction à la main (avec sauvegarde préalable).

## Déploiement automatique (webhook GitHub -> VPS)

Un push sur `main` part en production **seulement si la CI est verte**, sans qu'aucune clé SSH vers le serveur ne soit confiée à GitHub. Même mécanisme que free-poker-planning sur ce serveur.

```
push main --> CI (tests + sauvegarde) --verte--> webhook workflow_run
   --> nginx :443 /_deploy --> conteneur deploy 127.0.0.1:8781 (vérifie la signature HMAC)
       --> git fetch (deploy key lecture seule) + merge --ff-only <commit validé>
       --> dépose .deploy-rebuild-requested
           --> systemd esr-rebuild.path (hôte)
               --> deploy/host/esr-rebuild.sh : sauvegarde, build --pull, up -d --wait, /health
```

- **Le conteneur `deploy`** (`deploy/webhook/webhook.py`, Python sans dépendance) n'a pas accès à Docker : le socket Docker, c'est root sur le serveur, et c'est lui qui lit ce qui arrive d'Internet. Il n'agit que sur un `workflow_run` terminé en `success`, du workflow `ci.yml`, déclenché par un push sur `main`, pour le dépôt `deneus/eat-sleep-repeat`, et seulement si le commit est bien sur `origin/main`. Sans signature valide : 403. Système de fichiers en lecture seule, sans capabilities, sur son propre réseau (aucune route vers la base ni l'app).
- **L'hôte** (`deploy/host/`) refuse de reconstruire si la copie de travail est modifiée ou si `HEAD` n'est pas sur `origin/main`, après un `fetch` refait auprès de GitHub. Il fait une **sauvegarde chiffrée** avant (les migrations s'appliquent au démarrage de l'app) et s'arrête si elle échoue. **À garder en tête : avec ce mécanisme, pousser sur `main` exécute du code sur le serveur avec les droits de Docker.** C'est le prix du déploiement automatique.
- **Pas de retour arrière automatique** : si le build ou `/health` échoue, lire `journalctl -u esr-rebuild`, corriger, repousser. Ne touche jamais aux volumes (pas de `down -v`, pas de `prune`, pas de `git clean`).

### Mise en place (une fois, après l'installation ci-dessus)

Dans le clone, en tant que `deploy-denis` :

```sh
cd ~/application/eat-sleep-repeat
REPO=$PWD

# 1. Secret du webhook, dans son propre fichier (seul le conteneur deploy le reçoit).
umask 077
printf 'WEBHOOK_SECRET=%s\n' "$(openssl rand -hex 32)" > deploy/webhook.env
chmod 600 deploy/webhook.env
cat deploy/webhook.env          # la valeur sert à l'étape 4 côté GitHub

# 2. Activer le service dans .env.
cat >> .env <<EOF
COMPOSE_PROFILES=deploy
DEPLOY_UID=$(id -u)
DEPLOY_GID=$(id -g)
EOF
ss -ltn | grep 8781             # ne doit rien afficher (port libre)
docker compose up -d --build deploy
docker compose logs deploy      # "listening on :9000, deneus/eat-sleep-repeat on main"
```

Puis avec `sudo` :

```sh
# 3. Unités systemd (le script reste dans le clone : un push le met à jour).
for unit in esr-rebuild.service esr-rebuild.path; do
  sed -e "s|__REPO__|$REPO|g" -e "s|__USER__|$(stat -c %U "$REPO")|g" \
    "$REPO/deploy/host/$unit" | sudo tee "/etc/systemd/system/$unit" > /dev/null
done
sudo systemctl daemon-reload
sudo systemctl enable --now esr-rebuild.path
```

nginx : le vhost `deploy/nginx/eat-sleep-repeat.conf` contient déjà `location = /_deploy`. S'il a été installé avant cette section, reporter ce bloc à la main dans `/etc/nginx/sites-available/eat-sleep-repeat`, puis `sudo nginx -t && sudo systemctl reload nginx`.

**4. Côté GitHub**, dépôt > **Settings > Webhooks > Add webhook** :

| Champ | Valeur |
|---|---|
| Payload URL | `https://<domaine>/_deploy` |
| Content type | `application/json` |
| Secret | la valeur de `WEBHOOK_SECRET` (`deploy/webhook.env`) |
| Events | *Let me select individual events* > **Workflow runs** uniquement |

GitHub envoie un `ping` à la création : la livraison (Recent Deliveries) doit répondre **200 pong**.

### Vérifier, dépanner

```sh
systemctl status esr-rebuild.path        # "active (waiting)"
docker compose logs -f deploy            # réception et avance rapide
journalctl -u esr-rebuild -f             # sauvegarde, build, up --wait, /health
touch .deploy-rebuild-requested          # relance une reconstruction à la main
```

- **`ignored: CI failure`** dans Recent Deliveries : normal, une CI rouge ne déploie pas.
- **`deploy failed: ... Not possible to fast-forward`** : le clone a divergé (commit local). Faire le ménage (`git status`, `git log origin/main..`).
- **`copie de travail modifiée : reconstruction annulée`** : fichier modifié à la main sur le serveur. `git status`, nettoyer, puis `touch .deploy-rebuild-requested`.
- **Le build a échoué** : le drapeau est déjà effacé, rien ne réessaie tout seul. Corriger et repousser, ou `touch` du drapeau.
- **Après une modification de `deploy/host/*.path` ou `*.service`** : rejouer l'étape 3. Le script `.sh`, lui, se met à jour par le push.
- **Rotation du secret** : nouvelle valeur dans `deploy/webhook.env`, `docker compose up -d deploy`, puis la même valeur dans le webhook GitHub.

## Conventions de données

- **Horodatage de chaque donnée** : tout ce qui est stocké porte une heure et sa provenance (`time_source`) : `photo` (heure de prise de la photo, si Claude la voit sur l'image ou la reçoit avec), sinon `chat` (heure donnée par Denis), sinon `received` (heure de réception par le serveur, quand aucune heure n'est fournie), ou `import` (heure lue dans un fichier importé). Repas, séances et pratiques : l'heure de l'événement (`eaten_at`, `started_at`, `done_at`) devient facultative et vaut l'heure de réception si absente. Nuits, BiPAP et facteurs : `recorded_at` (dernière saisie) et `field_times`, l'heure et la provenance de chaque champ, car ces lignes se complètent en plusieurs fois. Chaque prise de médicament ou complément a un `taken_at`, par défaut l'heure de la saisie. Les recettes ne sont pas des événements : elles gardent `created_at` / `updated_at`. Le journal d'audit garde en plus l'heure serveur de chaque écriture.
- **Jour** : date locale `Europe/Amsterdam`. Toutes les heures sont stockées en `timestamptz`. Une heure envoyée sans décalage (`2026-12-12T19:30`) est lue en heure locale ; avec décalage (`+01:00`, `Z`), c'est l'instant exact. Heure inexistante (passage à l'heure d'été, 02:30 le dernier dimanche de mars) : avancée d'une heure. Heure ambiguë (02:30 le dernier dimanche d'octobre) : première occurrence (heure d'été).
- **Nuit** : rattachée à la date du **réveil** (`wake_date`). La nuit du 12 au 13 a `wake_date = 13`. Le réveil doit tomber ce jour-là, le coucher la veille ou le jour même. **Bonne nuit = `readiness_score` > 70.** Panel relevé chaque matin : score d'aptitude (`readiness_score`) et score de sommeil (`sleep_score`) affichés par Google Health, coucher, lever, durée, stades (léger, profond, paradoxal, éveil), temps au lit, VFC (`hrv_ms`) et son entropie (`hrv_entropy`), FC au repos et pendant le sommeil, SpO2, fréquence respiratoire, variation de température, nombre de périodes d'éveil du résumé des stades (`awake_count`, brèves comprises) et réveils complets de 5 min ou plus (`full_awakenings`).
- **Nutriments** : chaque valeur est une fourchette `{min, max, best}` avec `min <= best <= max`. Clés autorisées : voir `NUTRIENT_KEYS` dans `api/src/schemas.ts` (ajouter une clé là suffit : validation, totaux, export et corrélations suivent). Une clé inconnue est refusée.
- **Confiance** : `A` recette pesée, `B` recette connue et portion estimée, `C` photo seule. En `C`, chaque fourchette doit être ouverte (`min < max`), sauf une valeur nulle `0/0/0` (ex. caféine d'une salade). Un repas tiré d'une recette reçoit `A` s'il est pesé, sinon `B` (ou `C` si la recette est elle-même en `C`).
- **Repas depuis une recette** : `recipe_id` + `servings_eaten` sans `nutrients` = nutriments de la recette multipliés par les portions. Changer les portions plus tard recalcule.
- **Suppression** : logique (`deleted_at`). Les upserts par date (`PUT /nights`, `/bipap`, `/factors`) réactivent une ligne supprimée.
- **Upserts partiels** : `PUT /nights/{wake_date}`, `/bipap/{wake_date}` et `/factors/{day}` ne modifient que les champs envoyés ; `null` explicite vide un champ ; un champ absent est conservé. `intakes` remplace la liste entière ; `add_intakes` ajoute à la liste du jour.
- **Repas habituels = recettes** : les plats que Denis mange souvent (banana bread, dahl...) sont enregistrés une fois comme recettes exactes (ingrédients, quantités, nombre de portions, nutriments par portion). Quand il en parle, Claude retrouve la recette (`search_recipes`, alias compris) et enregistre le repas avec `recipe_id` + `servings_eaten` : les nutriments viennent de la recette, pas d'une nouvelle estimation. Recette inconnue : Claude demande la recette exacte et l'enregistre avant le repas.
- **Écarts et goûters** : `deviation = true` sur un repas qui sort des habitudes (plat hors recettes habituelles, recette modifiée, restaurant, gâteau, grignotage). Un goûter est un repas `snack`. Claude classe lui-même chaque écart d'après la photo, sans rien demander, dans `deviation_types` (plusieurs possibles) : `sweet` (sucré), `alcohol`, `rich` (gras ou copieux), `salty_processed` (salé ou industriel), `spicy` (épicé), `eating_out` (restaurant ou traiteur), `grazing` (grignotage). Un type renseigné implique `deviation = true`. L'alcool est aussi estimé en grammes (`alcohol_g`) dans les nutriments. Le repas tardif et la caféine ne sont pas des types : ils sont déjà captés par l'heure et `caffeine_mg`.
- **Médication** : dans `intakes` des facteurs du jour, avec `kind` = `medication` ou `supplement`.
- **Pratiques corporelles** (`practices`) : acupression (points dans `zones`, ex. `HT7 Shen Men`), auto-massage, respiration, méditation, étirements, yoga, chaleur (bain chaud, bouillotte), froid, autre. Une entrée par pratique ; Claude déduit le type et les zones de ce que dit Denis. Une pratique faite entre le coucher et le réveil (réveil nocturne) est rattachée à cette nuit (`night_practices_count`), sinon à la journée (du réveil jusqu'au coucher, après minuit compris).
- **Activités** (`activities`), surtout la soirée : télé, téléphone, ordinateur, jeux vidéo, lecture, travail, discussion ou visite, ménage, sortie, musique ou podcast. Claude déduit le type et une stimulation estimée (`low`, `moderate`, `high`). Fin d'une activité : `ended_at`, sinon début + `duration_min`, sinon début de l'activité suivante ou coucher (fin estimée, signalée). Sans coucher connu ni activité suivante, la durée reste inconnue plutôt qu'inventée.
- **Podcast pendant la marche** : `walk_podcast` dans les facteurs du jour, **non par défaut** (y compris les jours sans facteurs saisis).

### Champs calculés (jamais saisis)

- `sleep_score_estimated` (nuit) : score de sommeil estimé, méthode **`sleep_score@1`** reverse-engineerée dans Personal-GoogleHealth (`docs/sleep-score-formula.md`) : `50 × min(1, endormi / 511) + 44,883 + 16,994 × (profond + paradoxal) / endormi - 4,948 × hrv_entropy - 1,104 × awake_count`, bornée à 0-100, où endormi = léger + profond + paradoxal (jamais `sleep_duration_min`). Colonne générée par PostgreSQL : recalculée à chaque écriture, refusée en saisie, **nulle si une entrée manque** (jamais de score partiel). Erreur de généralisation mesurée : 1,23 point sur 41 nuits notées de 74 à 88 ; c'est une estimation de l'application, pas le score Google, qui reste dans `sleep_score` (valeur relevée). Changer la formule = une nouvelle colonne `sleep_score@2`, pas une modification.

- `moon_phase` (0 = nouvelle lune, 0.5 = pleine lune) et `moon_illumination` (0-1), calculés avec astronomy-engine à **minuit local entre J et J+1**, au milieu de la nuit analysée.
- `last_meal_to_bed_min` : du dernier repas au coucher de la nuit J -> J+1. Fenêtre : du réveil du jour J (ou 00:00 si inconnu) jusqu'au coucher. Une collation à 00:30 avant un coucher à 01:15 compte pour cette nuit, même si sa date locale (pour les totaux nutritionnels) est J+1.
- `dinner_share_kcal` : énergie (`best`) des repas `dinner` / énergie du jour.
- `practices_count`, `practice_min_total`, `practices_<type>` (un compteur par type), `last_practice_end_to_bed_min` : pratiques de la journée ; `night_practices_count` : pratiques pendant la nuit J -> J+1, exclues des variables explicatives des corrélations (elles suivent souvent une mauvaise nuit plus qu'elles ne la causent).
- **Soirée** (de 20h au coucher de la nuit J -> J+1, ou 4h si le coucher est inconnu ; après minuit compris) : `evening_activities_count`, `evening_activities_unknown_duration`, `evening_screen_min` (télé + téléphone + ordinateur + jeux), `evening_high_stimulation_min`, `evening_<type>_min` par type d'activité, `last_screen_end_to_bed_min`. Les minutes sont coupées à la fenêtre : une heure d'ordinateur de 19h30 à 20h30 compte 30 minutes.
- `meals_from_recipe`, `deviations_count`, `deviation_kcal_best`, `deviations_<type>` (un compteur par type d'écart), `snacks_count`, `snack_kcal_best` : nombre de repas tirés d'une recette, nombre et énergie (`best`) des écarts et des goûters du jour.
- Totaux journaliers : somme des `min`, des `max` et des `best`, avec la couverture (nombre de repas où chaque nutriment est renseigné).

### Alignement de l'export

La ligne du jour **J** contient les repas, le sport et les facteurs du jour J, et la nuit **J -> J+1** (`nights.wake_date = J+1`, colonnes `night_*`), ainsi que la BiPAP de cette même nuit (`bipap_*`). Le décalage est d'un jour calendaire, jamais de 24 h : il reste juste aux changements d'heure (testé sur les nuits du 28-29 mars et du 24-25 octobre 2026 dans `api/test/export.test.ts`).

## API REST

Préfixe `/api/v1`, JSON, `Authorization: Bearer <API_TOKEN>`, erreurs `application/problem+json` (avec `errors: [{field, message, expected}]`), pagination par curseur (`limit`, `cursor` -> `next_cursor`). La spécification complète est dans [`api/openapi.json`](api/openapi.json), aussi servie sur `GET /api/v1/openapi.json`.

| Méthode | Route | Rôle |
|---|---|---|
| GET, POST | `/recipes` | Lister, créer |
| GET | `/recipes/search?q=` | Recherche sans accents ni casse (nom, alias, tags, description) |
| GET, PATCH, DELETE | `/recipes/{id}` | |
| GET, POST | `/meals` | `?day=` ou `?from=&to=` |
| GET, PATCH, DELETE | `/meals/{id}` | |
| PUT | `/nights/{wake_date}` | Upsert partiel |
| GET | `/nights?from=&to=` | |
| PUT | `/bipap/{wake_date}` | Upsert partiel |
| GET | `/bipap?from=&to=` | |
| GET, POST | `/workouts` | `?from=&to=` |
| GET, PATCH, DELETE | `/workouts/{id}` | |
| PUT | `/factors/{day}` | Upsert partiel |
| GET | `/factors?from=&to=` | |
| GET, POST | `/practices` | Pratiques corporelles, `?from=&to=` |
| PATCH, DELETE | `/practices/{id}` | |
| GET, POST | `/activities` | Activités, `?from=&to=` |
| PATCH, DELETE | `/activities/{id}` | |
| GET | `/days/{day}` | Vue complète d'un jour |
| GET | `/days/{day}/nutrition` | Bilan nutritionnel : quantités, cibles, %, manques |
| GET, PUT | `/profile` | Poids, taille, année de naissance, sexe, cible de kcal |
| GET | `/export/daily?from=&to=&format=csv\|json&nutrients=range\|best` | Une ligne par jour |
| GET | `/stats/summary?from=&to=` | Jours complets, bonnes et mauvaises nuits, champs manquants |
| GET | `/stats/correlations?target=readiness_score&from=&to=` | Spearman, `n`, IC 95 % |
| POST | `/import/health`, `/import/bipap` | Imports en lot idempotents |
| GET | `/google/status` | État de l'import Google Health (sans jeton) |
| POST | `/google/sync` | Relit les dernières nuits dans Google Health (`{"days": N}` facultatif) |
| GET | `/health` (et `/api/v1/health`) | Sonde, sans authentification ni données |

Exemple :

```sh
curl -s -H "Authorization: Bearer $API_TOKEN" "https://<domaine>/api/v1/export/daily?from=2026-11-01&to=2026-11-30&format=csv" -o novembre.csv
```

### Bilan nutritionnel

`GET /days/{day}/nutrition` (outil MCP `get_nutrition`) compare les totaux du jour à des cibles journalières.

- **Protéines** : 1 g par kg de poids. **Autres cibles** : valeurs de référence EFSA pour adultes (rapport de synthèse 2017), limites OMS pour le sodium et les graisses saturées. Ce sont des repères de population, pas un avis médical.
- **Énergie** (`energy_basis`) : cible choisie (`energy_target_kcal`), sinon calories réellement dépensées ce jour-là selon la montre (journée finie), sinon moyenne des 14 derniers jours mesurés (au moins 5), sinon estimation (Mifflin-St Jeor x 1,6). La dépense d'une montre reste une estimation. Sans profil complet, les cibles qui en dépendent valent `null`.
- **Inconnu n'est pas un manque** : un nutriment jamais estimé va dans `not_estimated`, sans pourcentage. S'il n'est estimé que dans une partie des repas (`partial`), son total est un minimum et il n'entre pas dans `gaps`.
- **Journée incomplète** : `meals_not_logged` liste les repas principaux sans saisie ; les pourcentages ne portent alors que sur ce qui est enregistré.

### Corrélations

`GET /stats/correlations` calcule, pour chaque variable numérique du jour J, le coefficient de Spearman avec une mesure de la nuit J -> J+1 (`target` : `readiness_score` par défaut, ou `sleep_score`, `sleep_score_estimated`, `hrv_ms`, `resting_hr`, `sleep_duration_min`, `deep_min`, `rem_min`, `awake_min`, `spo2_avg`, `hr_sleep_avg`, `skin_temp_delta`, `respiratory_rate`, `hrv_entropy`, `awake_count`, `full_awakenings`), sur les paires complètes, avec `n` et un intervalle de confiance à 95 % (transformation de Fisher, erreur type `sqrt(1.06/(n-3))`).

- Sous `n` = 20 jours appariés, une variable n'a ni `rho` ni intervalle : elle apparaît dans `insufficient_n`, et `conclusive` vaut `false` si aucune variable n'atteint le seuil.
- Les autres mesures de la même nuit (`night_*`) sont exclues des variables explicatives : ce sont des résultats, pas des causes. `weekday` et `moon_phase` (circulaires) sont aussi exclues ; la lune passe par `moon_illumination`.
- Avec une soixantaine de variables testées, environ une sur vingt paraîtra « significative » par hasard. Le champ `verdict` le rappelle.

## Imports

Les nuits viennent de deux sources : l'import Google Health (automatique, ci-dessous) et les outils MCP (`log_night` pour le score d'aptitude et le score de sommeil affichés, que l'API ne fournit pas ; `log_bipap`). Les imports en lot sont **idempotents** : nuits, BiPAP et facteurs par date (upsert partiel), séances par clé naturelle `(source, started_at)`. Tout le lot passe dans une transaction : une ligne invalide annule l'import et l'erreur indique la ligne et le champ.

### Import Google Health (automatique)

Le serveur lit lui-même l'API Google Health v4, sans passer par le téléphone ni par Personal-GoogleHealth. Toutes les `GOOGLE_SYNC_INTERVAL_MIN` minutes (60 par défaut), il relit les `GOOGLE_SYNC_DAYS` dernières nuits (10 par défaut) : un passage manqué (serveur arrêté, montre synchronisée tard) est rattrapé au suivant, et rejouer une nuit la met à jour sans doublon ; une nuit identique à ce qui est stocké n'est pas réécrite (ni audit, ni horodatage), et seuls les champs qui changent le sont. `sync_google_health` (MCP) ou `POST /google/sync` forcent une relecture.

| Donnée Google | Champ de la nuit |
|---|---|
| `sleep` (nuit principale, siestes ignorées) | `bedtime`, `wake_time`, `time_in_bed_min`, `light_min`, `deep_min`, `rem_min`, `sleep_duration_min` (= léger + profond + paradoxal), `awake_min`, `awake_count` (nombre AWAKE du résumé des stades), `full_awakenings` (périodes d'éveil de 5 min ou plus) |
| `daily-heart-rate-variability` | `hrv_ms`, `hrv_entropy` |
| `daily-resting-heart-rate` | `resting_hr` |
| `daily-oxygen-saturation` | `spo2_avg` |
| `daily-respiratory-rate` | `respiratory_rate` |
| `daily-sleep-temperature-derivations` | `skin_temp_delta` (nuit - référence) |

- Jamais écrits par l'import : `readiness_score` et `sleep_score` (l'API ne les fournit pas), les notes, et tout champ que Google ne renvoie pas (une valeur absente n'efface pas une saisie). Une valeur renvoyée par Google remplace en revanche une saisie manuelle du même champ. Provenance : `source = import_health`, `field_times.<champ>.source = import`.
- Le score estimé `sleep_score_estimated` se calcule dès que stades, `hrv_entropy` et `awake_count` sont là.
- Une nuit "CLASSIC" (sans stades détaillés, montre mal portée) n'a ni stades ni éveils, donc pas de score estimé.
- **Calories dépensées** : `total-calories` (cumul par jour, 14 jours au plus par requête) va dans la table `daily_energy` et sert de cible d'énergie au bilan nutritionnel. Un échec ici n'empêche pas l'import des nuits. Une autorisation donnée avant cet ajout ne couvre pas l'activité : `calories_authorized: false` dans l'état, relancer l'étape 3 ci-dessous.
- Lecture seule, trois autorisations : `googlehealth.sleep.readonly`, `googlehealth.health_metrics_and_measurements.readonly` et `googlehealth.activity_and_fitness.readonly`, source limitée aux appareils portés (`google-wearables`).

**Mise en place (une fois) :**

1. Console Google Cloud, projet du client OAuth de Personal-GoogleHealth (ou un nouveau, avec la Google Health API activée) : ajouter `http://127.0.0.1:8765/callback` aux URI de redirection autorisées du client. **Vérifier l'état de publication de l'écran de consentement** : en mode « Test », Google fait expirer le jeton de renouvellement au bout de 7 jours environ, et l'import s'arrête chaque semaine.
2. Dans `.env` : `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_TOKEN_KEY` (`openssl rand -hex 32`), puis `docker compose up -d`.
3. Autoriser : `docker compose exec app node dist/scripts/google-auth.js`. Ouvrir l'adresse affichée sur votre poste, accepter ; le navigateur arrive sur une page en erreur `127.0.0.1:8765` (rien n'y écoute, c'est voulu) : copier son adresse complète et la coller dans le terminal. Le script vérifie `state` et PKCE, enregistre les jetons chiffrés (AES-256-GCM, clé hors base) et lance une première synchronisation.
4. État : `docker compose exec app node dist/scripts/google-auth.js --status`, ou `get_google_health_status` (MCP).

Si Google refuse le jeton (révoqué, expiré) : l'état passe à `reauth_required`, la synchronisation automatique s'arrête, et `get_missing_data` le signale dans `warnings` avec la commande à relancer (étape 3). Perdre `GOOGLE_TOKEN_KEY` oblige aussi à réautoriser.

### Formats canoniques

**JSON** `POST /import/health` :

```json
{
  "nights":   [{"wake_date": "2026-12-01", "readiness_score": 72, "hrv_ms": 40, "resting_hr": 55}],
  "workouts": [{"started_at": "2026-12-01T18:00:00+01:00", "type": "course", "duration_min": 35, "intensity": "moderate"}],
  "factors":  [{"day": "2026-12-01", "steps": 9500, "daylight_min": 45}]
}
```

`POST /import/bipap` : `{"nights": [{"wake_date": "2026-12-01", "usage_min": 420, "ahi": 1.8, "leak_avg": 6, "leak_p95": 22, "pressure_avg": 9.4}]}`.

**CSV** (`Content-Type: text/csv`, séparateur `,` ou `;`, décimales `.` ou `,`) : en-têtes = noms des champs. Cellule vide = champ non modifié ; `null` = champ vidé.

- `POST /import/health?kind=nights` : `wake_date` + champs de nuit (`bedtime`, `wake_time`, `sleep_duration_min`, `readiness_score`, `sleep_score`, `deep_min`, `rem_min`, `light_min`, `awake_min`, `resting_hr`, `hrv_ms`, `hr_sleep_avg`, `spo2_avg`, `skin_temp_delta`, `external_awakenings`, `respiratory_rate`, `time_in_bed_min`, `hrv_entropy`, `awake_count`, `full_awakenings`, `notes`)
- `?kind=workouts` : `started_at`, `type`, `duration_min`, `intensity` (`low`/`moderate`/`high`), `avg_hr`, `calories`, `notes`
- `?kind=factors` : `day` + champs de facteurs
- `POST /import/bipap` : `wake_date`, `usage_min`, `ahi`, `leak_avg`, `leak_p95`, `pressure_avg`, `events` (JSON), `notes`

### Script d'ingestion d'un export manuel

`api/scripts/import-file.ts` renomme les colonnes d'un fichier source vers les colonnes canoniques, décale les dates si besoin, convertit les durées `h:mm[:ss]` en minutes, puis envoie à l'API :

```sh
export API_URL=https://<domaine> API_TOKEN=...
# depuis le dossier qui contient le fichier, avec l'image déjà construite sur le VPS :
docker run --rm -e API_URL -e API_TOKEN -v "$PWD:/data:ro" eat-sleep-repeat:latest \
  node dist/scripts/import-file.js --kind nights --file /data/nuits.csv --dry-run
```

Options : `--map "Colonne source=champ,..."`, `--date-shift N`, `--duration-to-min col1,col2`, `--only-mapped`, `--dry-run` (affiche le CSV canonique sans rien envoyer). Le script peut aussi tourner sur votre poste, depuis `api/` : `npx tsx scripts/import-file.ts ...`.

### État des sources automatiques (recherche du 12 décembre 2026, à reconfirmer)

- **Fitbit / Google** : l'ancienne Fitbit Web API est remplacée par la Google Health API (`developers.google.com/health`), avec un nouveau consentement obligatoire. Les dates de fin de l'ancienne API divergent selon les sources (septembre à novembre 2026) : elle est très probablement déjà coupée. La table de compatibilité officielle liste le sommeil, la VFC quotidienne, la FC de repos, la SpO2 et des dérivés de température, **mais pas le score d'aptitude (readiness)**. Un développeur Fitbit le confirmait sur le forum communautaire. Conséquence : la cible de l'analyse, `readiness_score`, se saisira probablement à la main (photo de l'écran Fitbit + `log_night`), le reste pouvant venir d'un import.
- **Health Connect** : stockage local Android, sans API cloud. Les sources ne concordent pas sur la présence de la VFC écrite par l'app Fitbit ; rien n'indique que le readiness y soit. Les applications d'export vers fichier ou webhook n'ont pas pu être vérifiées : tester avec un échantillon avant d'écrire une correspondance de colonnes.
- **Google Takeout** : les noms et formats de fichiers ont changé au fil du temps ; seule méthode fiable : lister le contenu de votre propre archive.
- **BiPAP** : saisie retenue (12 décembre 2026) : Denis photographie chaque matin l'écran résumé de l'appareil et Claude l'enregistre avec `log_bipap` (wake_date = date de la photo). L'import de fichiers reste disponible pour un historique. Marque et modèle à préciser (la première photo devrait les montrer). Pour ResMed (AirSense/AirCurve) et Philips DreamStation, la voie la plus sûre semble être la carte SD lue par OSCAR, puis l'export CSV. **Les noms de colonnes du CSV OSCAR n'ont pas pu être vérifiés** : aucune correspondance n'est codée en dur. Exporter un « Summary » depuis votre OSCAR, me transmettre la ligne d'en-tête, et on fixe le `--map`. Attention : OSCAR date probablement une nuit au jour du coucher, d'où `--date-shift 1` pour obtenir `wake_date` (à confirmer sur vos données).

## Sauvegardes

- Le service `backup` lance chaque jour à `BACKUP_HOUR` (heure locale) `pg_dump --format=custom | age --recipient <clé publique>` vers `BACKUP_DIR/journal-AAAAMMJJ-HHMMSS.dump.age`, vérifie l'en-tête de chiffrement, puis supprime les fichiers de plus de `BACKUP_RETENTION_DAYS` jours.
- Sauvegarde immédiate : `docker compose run --rm backup backup`.
- **Copie hors du VPS** (à mettre en place, non fourni) : une sauvegarde sur le même disque ne protège pas d'une perte du VPS. Par exemple un `rsync` quotidien depuis votre poste ou un `rclone` vers un stockage objet. Les fichiers sont chiffrés, la copie peut aller sur un stockage tiers.

### Restauration (procédure testée)

Sur une base vide (nouveau VPS, ou volume recréé) :

```sh
# 1. Copier la clé privée sur le VPS le temps de la restauration (lisible par l'uid 70 du conteneur)
scp journal-backup.key vps:/tmp/journal-backup.key
sudo chown 70:70 /tmp/journal-backup.key && sudo chmod 400 /tmp/journal-backup.key
# 2. Démarrer uniquement la base, puis restaurer
docker compose up -d db
docker compose run --rm -v /tmp/journal-backup.key:/key:ro backup restore /backups/journal-20261212-030000.dump.age /key
# 3. Effacer la clé du VPS, démarrer le reste
sudo shred -u /tmp/journal-backup.key
docker compose up -d
```

`restore` refuse une base qui contient déjà des données ; `FORCE=1` (`-e FORCE=1`) écrase avec `pg_restore --clean`. Le test automatisé `sh scripts/test-backup-restore.sh` (aussi en CI) fait tout le cycle : base source + semaine de démonstration, sauvegarde chiffrée avec une clé générée, restauration sur une base vide, comparaison d'empreintes table par table, refus sur une base non vide.

## Rotation des jetons

Plusieurs jetons peuvent être valides en même temps (séparés par des virgules), ce qui permet une rotation sans coupure.

**API** : ajouter le nouveau jeton (`API_TOKENS=<ancien>,<nouveau>`), `docker compose up -d app`, mettre à jour les scripts clients, retirer l'ancien, `docker compose up -d app`.

**MCP** : même principe, mais claude.ai ne permet pas de modifier l'authentification d'un connecteur : le supprimer et le recréer avec le nouveau jeton (voir [docs/CONNECTEUR.md](docs/CONNECTEUR.md)).

Le journal d'audit enregistre l'empreinte courte du jeton utilisé (`api:1a2b3c4d`, `mcp:...`), ce qui montre quand l'ancien jeton n'est plus utilisé :

```sh
docker compose exec db psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT actor, max(at) FROM audit_log GROUP BY actor"
```

## Sécurité

- HTTPS obligatoire : nginx de l'hôte avec certificat certbot, HSTS posé par l'app. L'app ne publie qu'un port, sur la boucle locale (`127.0.0.1:8780`) ; nginx ne relaie que `/health`, `/api/v1/*` et `/mcp`.
- Tout est authentifié sauf `/health`, qui ne renvoie que `{"status":"ok"}`. Jetons comparés par empreinte SHA-256 en temps constant ; jetons API et MCP distincts (refus au démarrage s'ils se recoupent).
- Limitation de débit par IP (300 req/min) et blocage après 20 échecs d'authentification en 15 minutes.
- Journal d'audit de toutes les écritures (`audit_log` : qui, quand, quel outil ou quelle route, payload), dans la même transaction que l'écriture.
- PostgreSQL protégé par mot de passe, sur un réseau Docker interne sans accès Internet, sans port publié. Conteneur `app` en système de fichiers lecture seule, sans capacités Linux, `no-new-privileges`.
- Journaux d'accès sans corps de requête (données de santé).
- Sauvegardes chiffrées par clé publique : la clé privée n'est jamais sur le VPS.
- Aucun secret dans le dépôt (`.env*` ignorés, sauf `.env.example`).

## Démonstration et purge

```sh
docker compose exec app node dist/scripts/seed-demo.js --from 2026-11-30   # une semaine fictive, marquée [démo]
docker compose exec app node dist/scripts/purge.js --demo                 # retire uniquement la démo
docker compose exec app node dist/scripts/purge.js --all --yes-delete-everything   # vide tout (sauvegarder avant)
```

## Développement et tests

Tout tourne dans Docker (runtime Linux identique à la CI et à la prod) :

```sh
sh scripts/test.sh                 # typecheck + 72 tests sur un vrai PostgreSQL (crée .env.test au 1er lancement)
sh scripts/test.sh test/export.test.ts   # chemin relatif à api/
sh scripts/test-backup-restore.sh  # cycle sauvegarde -> restauration
docker run --rm -v "$PWD/api:/app" -w /app node:26.13.0-alpine npx tsx scripts/gen-openapi.ts   # régénère api/openapi.json
```

Un test échoue si `api/openapi.json` n'est plus à jour. La CI GitHub Actions (`.github/workflows/ci.yml`) lance les deux scripts et `npm audit`.

Organisation du backend (`api/`) : `src/schemas.ts` (validation), `src/services/*` (logique métier), `src/api/routes.ts` (registre des routes, source de l'OpenAPI), `src/mcp/server.ts` (outils MCP), `migrations/*.sql`, `scripts/` (démo, purge, import, OpenAPI), `test/`. Voir aussi « Structure du dépôt » en haut de ce fichier.

## Limites connues

- Le score d'aptitude n'est exposé par aucune API connue : saisie manuelle probable.
- Pas d'import automatique Fitbit, Health Connect ou BiPAP : uniquement les formats canoniques et le script de correspondance, en attendant des exemples réels de fichiers.
- Médication : exportée en texte (`intakes`, `medications`), donc absente des corrélations. Des colonnes par médicament (pris oui/non) sont possibles si utile.
- Heure de la photo : rien n'indique que claude.ai transmette au modèle les métadonnées EXIF d'une image (non vérifié). En pratique, `time_source = photo` ne sera utilisé que si l'heure est visible sur l'image (écran de la BiPAP, de la montre). Sinon c'est l'heure du chat ou de réception ; envoyer la photo juste après le repas donne une heure de réception proche de la réalité. Lire l'EXIF demanderait un envoi direct du fichier au serveur (endpoint d'upload, non fait).
- Photos : seule la description textuelle est stockée (`photo_ref` est un champ texte libre) ; pas d'endpoint d'upload en version 1.
- Le connecteur claude.ai n'a pas été testé de bout en bout (nécessite le déploiement).
- Le conteneur PostgreSQL utilise le compte propriétaire de la base pour l'application ; un rôle applicatif aux droits réduits serait un durcissement possible.
