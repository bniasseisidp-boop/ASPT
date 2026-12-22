ALTER TABLE "StockLevel"
ADD COLUMN "lastAlertAt" TIMESTAMP(3);

ALTER TABLE "Movement"
ADD COLUMN "correctionOfId" UUID;

CREATE TABLE "AlertSettings" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "dailyReminderTime" VARCHAR(5) NOT NULL DEFAULT '08:00',
    "smtpConfigEncrypted" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AlertSettings_pkey" PRIMARY KEY ("id")
);

INSERT INTO "AlertSettings" ("id", "dailyReminderTime", "updatedAt")
VALUES (1, '08:00', CURRENT_TIMESTAMP);

CREATE TABLE "StockAlertRecipient" (
    "sectorId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StockAlertRecipient_pkey" PRIMARY KEY ("sectorId", "userId")
);

CREATE INDEX "StockAlertRecipient_userId_idx"
ON "StockAlertRecipient"("userId");

CREATE INDEX "Movement_correctionOfId_idx"
ON "Movement"("correctionOfId");

ALTER TABLE "StockAlertRecipient"
ADD CONSTRAINT "StockAlertRecipient_sectorId_fkey"
FOREIGN KEY ("sectorId") REFERENCES "Sector"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "StockAlertRecipient"
ADD CONSTRAINT "StockAlertRecipient_userId_fkey"
FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Movement"
ADD CONSTRAINT "Movement_correctionOfId_fkey"
FOREIGN KEY ("correctionOfId") REFERENCES "Movement"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
