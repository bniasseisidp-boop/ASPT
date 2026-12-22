# Déploiement ASPT

## Prérequis sur le serveur Hostinger

- Un VPS Linux avec Docker Engine et Docker Compose.
- Un sous-domaine créé dans le panneau DNS.
- Un nom DNS pointant vers l’adresse IP du VPS.
- Un certificat HTTPS valide.

## Préparer les secrets

Sur le serveur, créez un fichier `.env` privé à la racine du projet. Ne publiez jamais ce fichier sur GitHub.

Générez les clés avec OpenSSL :

```bash
openssl rand -hex 32
openssl rand -base64 48
```

Exemple de `.env` :

```dotenv
NODE_ENV=production
APP_ORIGIN=https://aspt.multibrain.cloud
POSTGRES_USER=aspt_owner
POSTGRES_PASSWORD=<mot-de-passe-postgres-produit>
POSTGRES_DB=aspt_stock
APP_DB_PASSWORD=<mot-de-passe-app-produit>
DATABASE_URL=postgresql://aspt_app:<mot-de-passe-app-produit>@postgres:5432/aspt_stock?schema=public
MIGRATION_DATABASE_URL=postgresql://aspt_owner:<mot-de-passe-postgres-produit>@postgres:5432/aspt_stock?schema=public
APP_ENCRYPTION_KEY=<64-caractères-hexadécimaux>
BOOTSTRAP_TOKEN=<jeton-bootstrap-long>
TOTP_ISSUER=ASPT
SESSION_TTL_HOURS=8
```

## Construire et démarrer

```bash
docker compose up -d --build postgres
docker compose exec postgres sh -lc 'pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
docker compose run --rm api node apps/api/dist/main.js
docker compose up -d --build api web
docker compose ps
```

Avant `api`, appliquez la migration depuis un conteneur disposant des scripts Prisma ou exécutez `npx prisma migrate deploy` dans le conteneur API.

## Activer HTTPS

Le frontend écoute seulement sur `127.0.0.1:8080` et doit être placé derrière un proxy inverse tel que Caddy ou Nginx. Configurez le sous-domaine pour proxifier vers `http://127.0.0.1:8080`, puis forcez HTTP vers HTTPS.

Configuration du proxy à adapter dans Hostinger ou sur le serveur :

```nginx
server {
    listen 80;
    server_name aspt.multibrain.cloud;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl http2;
    server_name aspt.multibrain.cloud;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
    }
}
```

## Initialisation du premier compte

1. Déployez l’application en HTTPS.
2. Ouvrez le sous-domaine.
3. Créez le super administrateur avec `BOOTSTRAP_TOKEN`.
4. Configurez immédiatement la double authentification.
5. Supprimez ou remplacez `BOOTSTRAP_TOKEN` après l’initialisation.

## SMTP Gmail

- Serveur : `smtp.gmail.com`
- Port : `587`
- TLS : désactivé
- Adresse expéditeur : adresse Gmail
- Identifiant : adresse Gmail
- Mot de passe : mot de passe d’application Gmail

## Sauvegardes

```bash
docker compose exec -T postgres pg_dump -U aspt_owner -d aspt_stock > aspt_stock_$(date +%F).sql
```

Conservez séparément `APP_ENCRYPTION_KEY`, les sauvegardes et les fichiers SQL.
