# Ajouter le serveur MCP comme connecteur personnalisé dans claude.ai

Ce guide s'appuie sur la documentation développeur des connecteurs Claude, lue le 12 décembre 2026 :

- https://claude.com/docs/connectors/building.md
- https://claude.com/docs/connectors/building/authentication.md
- https://claude.com/docs/connectors/custom/add-unlisted.md
- https://platform.claude.com/docs/en/api/ip-addresses

**Ce qui n'a pas pu être vérifié** : l'article du centre d'aide (support.claude.com, « Building custom connectors via remote MCP servers ») renvoyait une erreur 404 au moment de la lecture, et aucune page ne montrait de date de mise à jour. Les libellés exacts de l'interface ci-dessous viennent de la documentation, pas d'une capture de l'interface. Ils peuvent différer légèrement ; le principe (URL + en-tête d'authentification) reste le même. Le test de bout en bout depuis claude.ai n'a pas encore été fait : il faut d'abord déployer sur le VPS.

## Ce que claude.ai attend, et ce que fait ce serveur

| Exigence (doc Claude) | Ce serveur |
|---|---|
| Transport Streamable HTTP (SSE déprécié) | Streamable HTTP sur `https://<DOMAIN>/mcp`, SDK MCP TypeScript v2, protocole 2026-07-28 avec repli 2025 sans état |
| Authentification : OAuth (DCR ou CIMD), en-têtes statiques, ou aucune | **En-tête statique** `Authorization: Bearer <jeton MCP>` |
| Pas de jeton dans l'URL | Le jeton passe uniquement par l'en-tête |
| Noms d'en-tête acceptés sans validation : `authorization`, `x-api-key`, `x-auth-token` | `authorization` |
| Réponse d'outil d'environ 150 000 caractères au plus | Réponses plafonnées à 140 000 caractères, export paginé par 60 jours |
| Délai par appel d'outil : 240 s | Les outils répondent en moins d'une seconde sur ce volume |
| Annotations `title`, `readOnlyHint`, `destructiveHint` | Présentes sur les 27 outils |

### Pourquoi un jeton statique et pas OAuth

- La documentation Claude accepte les en-têtes statiques pour les connecteurs personnalisés (Free, Pro, Max, Team, Enterprise).
- Un seul utilisateur : un jeton aléatoire de 48 caractères, en HTTPS, avec limitation des échecs d'authentification, protège autant qu'un serveur OAuth maison, avec beaucoup moins de code à maintenir. Il n'y a pas de page de connexion à attaquer.
- Le SDK MCP v2 a gelé et déprécié ses briques de serveur d'autorisation (`@modelcontextprotocol/server-legacy/auth`) et recommande un fournisseur d'identité dédié.
- **Contrepartie** : le jeton n'expire pas tout seul, et claude.ai ne permet pas de modifier l'authentification d'un connecteur déjà ajouté. Pour changer de jeton, il faut supprimer le connecteur et le recréer (voir « Rotation » plus bas).
- La vérification du jeton est isolée dans `api/src/auth.ts` (`TokenVerifier`) : passer à OAuth plus tard (Keycloak, Authentik, Auth0...) ne touche qu'à cet endroit et à la route `/mcp`.

## Étapes

### 1. Déployer et vérifier depuis l'extérieur

Après l'installation décrite dans le README, depuis votre poste :

```sh
curl -s https://<DOMAIN>/health
# {"status":"ok"}

curl -s -o /dev/null -w '%{http_code}\n' -X POST https://<DOMAIN>/mcp
# 401 (attendu : pas de jeton)
```

Puis un vrai échange MCP avec le jeton (remplacer `<MCP_TOKEN>` par une valeur de `MCP_TOKENS`) :

```sh
curl -s https://<DOMAIN>/mcp \
  -H "Authorization: Bearer <MCP_TOKEN>" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"1"}}}'
```

La réponse doit contenir `"name":"eat-sleep-repeat"`. Attention : cette commande laisse le jeton dans l'historique du shell ; effacer la ligne ensuite (`history -d`).

### 2. Ajouter le connecteur dans claude.ai

1. Ouvrir claude.ai, puis **Paramètres** > **Connecteurs** (Settings > Connectors).
2. Cliquer **Ajouter un connecteur personnalisé** (Add custom connector).
3. Nom : `eat-sleep-repeat`.
4. URL : `https://<DOMAIN>/mcp` (sans `/sse` à la fin : une URL en `/sse` sélectionne l'ancien transport).
5. Dans les paramètres avancés d'authentification, choisir l'authentification par **en-tête de requête** (Request headers / API key), pas OAuth.
6. Nom de l'en-tête : `Authorization`. Valeur : `Bearer <MCP_TOKEN>`. La valeur est envoyée telle quelle : le mot `Bearer` suivi d'un espace est obligatoire.
7. Enregistrer. claude.ai se connecte et liste les 27 outils.

Si l'interface ne propose que OAuth : la fonction d'en-têtes statiques n'est pas (ou plus) disponible sur votre compte. Me le signaler : il faudra brancher un serveur d'autorisation OAuth (voir « Pourquoi un jeton statique »).

### 3. Activer le connecteur dans une conversation

Dans une nouvelle conversation, ouvrir le menu des outils (bouton « + » ou icône d'outils sous la zone de saisie) et activer **eat-sleep-repeat**. Pour chaque outil, claude.ai permet de choisir « toujours autoriser » ou « demander à chaque fois ». Recommandation : autoriser sans confirmation les outils de lecture (`get_*`, `list_meals`, `search_recipes`, `export_daily`) et laisser la confirmation sur `delete_meal` et `delete_workout`.

### 4. Test d'acceptation (critère 1 de la spécification)

Coller ce message dans la conversation :

> Crée une recette « Dahl test » (4 portions, 420 kcal par portion, confiance A). Enregistre pour aujourd'hui un petit-déjeuner (porridge, photo et notes), un déjeuner (salade, photo seule) et un dîner d'une portion et demie du dahl. Enregistre la nuit de cette nuit (réveil demain, coucher 23 h, score d'aptitude 74), une séance de course de 40 minutes à 18 h d'intensité modérée, et les facteurs du jour (caféine 160 mg, dernier café à 14 h, stress 1). Puis montre-moi la journée avec get_day.

Résultat attendu : `get_day` renvoie 3 repas, les totaux, la séance, les facteurs, la nuit suivante (`night_after`) et `good_night: true`. Le même scénario est automatisé dans `api/test/mcp.test.ts` contre un serveur local ; c'est le test depuis claude.ai qui reste à faire.

Pour nettoyer ensuite : `delete_meal` sur les trois repas, ou via l'API.

## Rotation du jeton MCP

1. Générer un nouveau jeton : `openssl rand -base64 48 | tr -d '\n=+/'`.
2. Dans `.env`, l'ajouter : `MCP_TOKENS=<ancien>,<nouveau>`, puis `docker compose up -d app`.
3. Dans claude.ai, supprimer le connecteur et le recréer avec le nouveau jeton (l'authentification d'un connecteur existant n'est pas modifiable).
4. Retirer l'ancien jeton de `MCP_TOKENS`, puis `docker compose up -d app`.

Le journal d'audit enregistre l'empreinte courte du jeton utilisé (`mcp:1a2b3c4d`) : on voit quand l'ancien n'est plus utilisé.

## Filtrage réseau optionnel

La documentation Anthropic publie les plages IP sortantes utilisées pour joindre les serveurs MCP : `160.79.104.0/21` et `153.61.208.0/20`. Elles sont partagées par tous les clients d'Anthropic : ce filtrage réduit le bruit (robots, scans) mais ne remplace pas le jeton. Pour l'activer, ajouter ces lignes dans le bloc `location = /mcp` du vhost nginx (`/etc/nginx/sites-available/eat-sleep-repeat` sur le VPS, et `deploy/nginx/eat-sleep-repeat.conf` dans le dépôt), puis `sudo nginx -t && sudo systemctl reload nginx` :

```nginx
allow 160.79.104.0/21;
allow 153.61.208.0/20;
deny all;
```

`/health` et `/api/v1/` restent ouverts (scripts d'import, future appli). Vérifier les plages sur la page de la documentation avant d'activer : elles peuvent changer, et une plage obsolète coupe le connecteur.

## Dépannage

| Symptôme | Piste |
|---|---|
| claude.ai indique une erreur d'authentification | Valeur de l'en-tête sans `Bearer `, jeton API au lieu du jeton MCP, ou espace en trop. `docker compose logs app \| grep '"path":"/mcp"'` montre les 401. |
| 429 | Trop d'échecs d'authentification depuis la même IP (20 par 15 min par défaut). Attendre ou redémarrer `app`. |
| Le connecteur ne liste aucun outil | Tester l'étape 1 (initialize) ; vérifier que nginx relaie bien `/mcp` (`location = /mcp` du vhost) et que `curl -s http://127.0.0.1:8780/health` répond sur le VPS. |
| Erreur de certificat | DNS du domaine, `sudo certbot certificates`, `sudo nginx -t`. |
| Réponse trop volumineuse | Réduire la période ; `export_daily` pagine par 60 jours (`next_from`). |
