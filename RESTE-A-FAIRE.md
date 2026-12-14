# Reste à faire

## Nom du projet

- Projet renommé **eat-sleep-repeat** le 12 décembre 2026 (code, Compose, images, serveur MCP, docs). Reste : renommer le dossier local `journal-repas-sommeil` (session Claude Code fermée) et nommer le dépôt GitHub ainsi à sa création.

## À brainstormer avec Fable : relances proactives de Claude (friction minimale)

Objectif : que ce soit Claude qui vienne chercher l'information au bon moment, plutôt que Denis qui doive penser à tout envoyer. Exemples de moments et de questions :

- **Au réveil** : « Photo du résumé BiPAP ? », score d'aptitude, comment s'est passée la nuit.
- **Après le déjeuner (et les autres repas)** : « Qu'est-ce que tu as mangé ? Tu as une photo ? » ; c'était une recette habituelle, combien de portions, un écart ?
- **Le soir** : activités après 20h, médicaments et compléments, pratiques (acupression...), podcast pendant la marche.
- **Ne relancer que ce qui manque** : s'appuyer sur `get_missing_data` pour ne pas redemander ce qui est déjà saisi.

Questions à trancher pendant le brainstorm :

- **Canal** : notification sur le téléphone qui ouvre une conversation claude.ai déjà prête, tâche planifiée côté Claude, ou service de notification envoyé par le VPS (ex. ntfy, Pushover) avec un lien. Aucune de ces options n'a été vérifiée : contrôler ce que claude.ai et l'application mobile permettent aujourd'hui.
- **Déclencheurs** : heures fixes, heures habituelles apprises des données (heure moyenne du déjeuner), ou absence de donnée à une heure donnée (pas de déjeuner enregistré à 14h).
- **Fréquence acceptable** : combien de relances par jour avant que ça devienne pénible ; regroupement (une seule relance le soir pour tout ce qui manque).
- **Forme des questions** : courtes, une seule à la fois, réponse possible par photo seule ou par un mot.

## Déploiement et vérifications

- Déployer sur le VPS (README), puis ajouter le connecteur dans claude.ai et faire le test d'acceptation (CONNECTEUR.md). Pas encore fait.
- Vérifier que claude.ai propose bien l'authentification par en-tête pour un connecteur personnalisé (lu dans la doc, pas vu dans l'interface).
- Lancer la CI une fois le dépôt poussé sur GitHub (jamais exécutée).
- Mettre en place une copie des sauvegardes hors du VPS.

## Données à fournir par Denis

- Photo du résumé BiPAP du matin : marque et modèle, champs affichés (ajuster le schéma si un champ utile manque).
- Recettes exactes des plats habituels (banana bread, dahl...).

## Pistes notées, non commencées

- Colonnes « pris oui/non » par médicament, pour les faire entrer dans les corrélations.
- Envoi direct des photos au serveur pour lire leur heure de prise de vue (EXIF).
- Rôle PostgreSQL applicatif aux droits réduits.
