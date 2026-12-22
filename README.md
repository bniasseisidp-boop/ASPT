# Gestion de stock ASPT

Application de gestion des stocks, demandes et mouvements, construite avec React, NestJS et PostgreSQL.

## Préparer l’environnement local

Prérequis : Node.js 22.12 ou plus récent, npm et Docker Compose.

```bash
npm install
npm run setup
npm run dev
```

Le script de préparation crée des secrets locaux dans `.env`, démarre PostgreSQL et applique les migrations. Le rôle utilisé par l’application n’a pas les droits de modification du journal d’audit ; les opérations de migration utilisent un compte distinct.

Ouvrez `http://127.0.0.1:5173`. Sur l’écran de connexion, initialisez le premier compte super administrateur avec la valeur `BOOTSTRAP_TOKEN` de `.env`, puis configurez une application d’authentification. Aucun compte ni mot de passe n’est précréé.

## Alertes email

L’admin choisit les destinataires actifs pour chaque secteur et l’heure du rappel quotidien. Le super administrateur saisit les paramètres SMTP dans l’interface, puis peut envoyer un email de test. Les identifiants SMTP sont chiffrés en base avec `APP_ENCRYPTION_KEY` et ne sont jamais renvoyés au navigateur. Conservez cette clé dans les secrets du serveur et dans une sauvegarde sécurisée ; sans elle, les paramètres SMTP enregistrés ne pourront pas être déchiffrés.

Après mise à jour du code, appliquez les migrations avant de redémarrer l’API :

```bash
npm run db:migrate
```

Cette migration ajoute les réglages d’alertes et les liens de correction sans effacer les stocks, demandes ou mouvements existants.

## Vérification

```bash
npm run build
npm test
```

Les services de production doivent utiliser HTTPS, des secrets distincts gérés hors du dépôt, des sauvegardes testées et une configuration PostgreSQL dédiée. N’utilisez pas les secrets de l’environnement local en production.
