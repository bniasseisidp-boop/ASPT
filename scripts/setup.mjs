import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const envPath = new URL("../.env", import.meta.url);
if (existsSync(envPath)) {
  console.log("Configuration locale existante conservée.");
} else {
  const password = randomBytes(32).toString("base64url");
  const appPassword = randomBytes(32).toString("base64url");
  const encryptionKey = randomBytes(32).toString("hex");
  const bootstrapToken = randomBytes(32).toString("base64url");
  const databaseUrl = `postgresql://aspt_app:${appPassword}@127.0.0.1:5432/aspt_stock?schema=public`;
  const migrationDatabaseUrl = `postgresql://aspt_owner:${password}@127.0.0.1:5432/aspt_stock?schema=public`;
  const configuration = [
    "NODE_ENV=development",
    "PORT=3000",
    "APP_ORIGIN=http://127.0.0.1:5173",
    `DATABASE_URL=${databaseUrl}`,
    `MIGRATION_DATABASE_URL=${migrationDatabaseUrl}`,
    "POSTGRES_USER=aspt_owner",
    `POSTGRES_PASSWORD=${password}`,
    `APP_DB_PASSWORD=${appPassword}`,
    "POSTGRES_DB=aspt_stock",
    `APP_ENCRYPTION_KEY=${encryptionKey}`,
    `BOOTSTRAP_TOKEN=${bootstrapToken}`,
    "TOTP_ISSUER=ASPT",
    "SESSION_TTL_HOURS=8",
    "",
  ].join("\n");
  writeFileSync(envPath, configuration, { mode: 0o600, flag: "wx" });
  chmodSync(envPath, 0o600);
  console.log("Secrets locaux aléatoires créés dans .env (permissions 0600).");
}

const apiEnv = new URL("../apps/api/.env", import.meta.url);
if (!existsSync(apiEnv)) symlinkSync(fileURLToPath(envPath), fileURLToPath(apiEnv));

for (const [command, args] of [
  ["npm", ["run", "prisma:generate", "--workspace", "apps/api"]],
  ["docker", ["compose", "up", "-d", "--wait", "postgres"]],
  ["npm", ["run", "db:migrate"]],
]) {
  const result = spawnSync(command, args, { stdio: "inherit", shell: false });
  if (result.error) {
    console.error(`Impossible d’exécuter ${command}: ${result.error.message}`);
    process.exit(result.status || 1);
  }
  if (result.status !== 0) process.exit(result.status || 1);
}

console.log("Base prête. Initialisez le premier compte administrateur depuis l’écran de connexion avec le code BOOTSTRAP_TOKEN du fichier .env.");
