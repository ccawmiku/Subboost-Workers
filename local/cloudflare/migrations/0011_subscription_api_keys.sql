CREATE TABLE "SubscriptionApiKey" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "ownerId" TEXT NOT NULL REFERENCES "LocalAdmin"("id") ON DELETE CASCADE,
  "name" TEXT NOT NULL,
  "keyHash" TEXT NOT NULL UNIQUE,
  "prefix" TEXT NOT NULL,
  "permission" TEXT NOT NULL DEFAULT 'write',
  "authFingerprint" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL,
  "updatedAt" TEXT NOT NULL,
  "expiresAt" TEXT NOT NULL,
  "lastUsedAt" TEXT,
  "revokedAt" TEXT
);
CREATE INDEX "SubscriptionApiKey_ownerId_idx" ON "SubscriptionApiKey"("ownerId");
