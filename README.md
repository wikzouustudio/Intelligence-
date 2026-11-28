# Orbi

**Le réseau social où ta photo peut faire la Une.**

Orbi mélange la clarté d'un moteur de recherche (page épurée, grande barre de recherche, « Environ N résultats ») et l'univers photo d'un réseau social (fil, stories, double-tap pour aimer, profils en grille).

## L'idée qui attire : le Spot
Chaque jour, un thème (« Golden hour », « Reflets », « Nuit étoilée »…).
1. **Publie** ta photo sur le thème.
2. **Vote** en duels (deux photos, tu choisis) et gagne des Orbes.
3. **À minuit** (heure de Paris), la photo n°1 devient **la Une** : la première chose que toute la communauté voit en ouvrant l'app.

Classement en direct, compte à rebours, historique des Unes, +100 Orbes au gagnant.

## Fonctions
- Vrais comptes (nom d'utilisateur + mot de passe chiffré), connexion / déconnexion, suppression de compte
- Publication : photo de la galerie ou de l'appareil, 8 filtres, légende, lieu, #tags — ou « œuvre générative »
- Fil chronologique sans pub (Pour toi / Abonnements / Spot), stories 24 h
- Likes, commentaires, enregistrements, abonnements, notifications
- Recherche : personnes, #tags, photos, recherche vocale, « J'ai de la chance »
- Orbes, séries de jours, niveaux ; signalement des publications ; comptes modérateurs
- Installable sur l'écran d'accueil (iPhone / Android), version ordinateur, mode clair / sombre

## Organisation
```
server.js      le serveur (API + base de données + photos) — aucune dépendance
public/        l'application (index.html, icônes, manifeste)
data/          créé automatiquement : base orbi.db + dossier uploads/ (à sauvegarder !)
```

## Lancer sur ton ordinateur
Il faut **Node.js 22.13 ou plus récent** (https://nodejs.org).
```
npm start
```
Puis ouvre http://localhost:3000

## Mettre en ligne
Le serveur a besoin d'un **disque permanent** pour garder la base et les photos (dossier `DATA_DIR`).

**Railway** (le plus simple)
1. railway.app → New Project → Deploy from GitHub repo → choisis ce dépôt.
2. Ajoute un **Volume** monté sur `/data`.
3. Variables : `DATA_DIR=/data` (et `ADMIN_HANDLES=ton_pseudo` pour être modérateur).
4. Settings → Networking → Generate Domain. C'est en ligne.

**Render / Fly.io / un VPS** : utilise le `Dockerfile` fourni, avec un disque persistant monté sur `/data`.

## Réglages (variables d'environnement)
| Variable | Rôle | Défaut |
|---|---|---|
| `PORT` | port HTTP | `3000` |
| `DATA_DIR` | dossier de la base et des photos | `./data` |
| `SPOT_TZ` | fuseau horaire du Spot (minuit) | `Europe/Paris` |
| `ADMIN_HANDLES` | pseudos modérateurs (séparés par des virgules) : peuvent supprimer n'importe quelle publication | vide |
| `TRUST_PROXY` | `0` pour ignorer l'en-tête `X-Forwarded-For` | activé |

Les signalements sont enregistrés dans la table `reports` de `data/orbi.db`.

## Sécurité
Mots de passe chiffrés (scrypt), jetons de session stockés hachés, limites anti-abus (inscription, connexion, publications, commentaires, votes), vérification du type réel des images, en-têtes de sécurité (CSP).
