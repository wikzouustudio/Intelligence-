# REIGN

**Un trône. Une photo. Tout le monde veut la place.**

Reign est un réseau photo construit autour d'un seul jeu : le roi de la colline.

1. Il y a toujours **une photo sur le trône**.
2. N'importe qui peut la **défier** : sa photo affronte celle du roi dans un **duel d'une heure**, voté par tout le monde (sauf les deux adversaires).
3. Plus de votes que le roi : la couronne change de tête. Égalité : le roi la garde.
4. Le chrono du règne tourne jusqu'à la chute. Couronnes, temps sur le trône et défenses s'affichent sur chaque profil, et les plus longs règnes entrent au panthéon.

Autour : fil de photos (double-tap pour aimer), commentaires, abonnements, notifications, recherche façon moteur (« J'ai de la chance » compris), filtres photo, mode clair/sombre.

## En ligne
La version en ligne est une page claude.ai avec base de données partagée :
https://claude.ai/artifact/5i66ZiC4R83DycYT9SLCL7
Pour que des amis publient et votent, partage-la depuis le menu **Partager** en les invitant comme **éditeurs**. Les autres visiteurs voient tout en lecture seule.

## Héberger soi-même
```
npm start            # Node.js 22.13 ou plus récent
```
Puis http://localhost:3000 — comptes avec pseudo + mot de passe, ouvert à tous.

- `public/app.html` : l'application (la même page que la version en ligne)
- `server.js` : petit serveur sans dépendance (comptes, base SQLite de documents, chaque membre n'écrit que ses propres données)
- `Dockerfile` : déploiement sur Railway, Render, Fly.io… avec un disque permanent monté sur `/data`

| Variable | Rôle | Défaut |
|---|---|---|
| `PORT` | port HTTP | `3000` |
| `DATA_DIR` | dossier de la base | `./data` |
| `ADMIN_HANDLES` | pseudos modérateurs (peuvent supprimer n'importe quelle photo) | vide |
