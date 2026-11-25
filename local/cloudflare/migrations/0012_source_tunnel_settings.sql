CREATE TABLE "SourceTunnelSettings" (
  "ownerId" TEXT NOT NULL PRIMARY KEY REFERENCES "LocalAdmin"("id") ON DELETE CASCADE,
  "encryptedSettings" TEXT NOT NULL
);
