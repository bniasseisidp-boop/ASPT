#!/bin/sh
set -eu

psql --set=ON_ERROR_STOP=1 \
  --username "$POSTGRES_USER" \
  --dbname "$POSTGRES_DB" \
  --set=app_password="$APP_DB_PASSWORD" <<'SQL'
CREATE ROLE aspt_app LOGIN PASSWORD :'app_password';
GRANT CONNECT ON DATABASE aspt_stock TO aspt_app;
GRANT USAGE ON SCHEMA public TO aspt_app;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM aspt_app;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  "User", "Establishment", "Sector", "UserMembership", "Item", "StockLevel",
  "StockRequest", "Movement", "Document", "AuthSession", "TwoFactorChallenge",
  "StockAlertRecipient"
  TO aspt_app;

GRANT SELECT, INSERT ON "AuditLog" TO aspt_app;
GRANT SELECT, UPDATE ON "BootstrapState" TO aspt_app;
GRANT SELECT, INSERT, UPDATE ON "AlertSettings" TO aspt_app;

ALTER DEFAULT PRIVILEGES FOR ROLE aspt_owner IN SCHEMA public
  REVOKE ALL ON TABLES FROM aspt_app;
SQL
