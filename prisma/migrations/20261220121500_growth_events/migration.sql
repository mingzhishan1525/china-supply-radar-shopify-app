-- CreateTable
CREATE TABLE "GrowthEvent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "eventType" TEXT NOT NULL,
    "eventTimestamp" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "utmSource" TEXT,
    "utmMedium" TEXT,
    "utmCampaign" TEXT,
    "landingPath" TEXT,
    "referrerOrigin" TEXT,
    "isTest" BOOLEAN,
    "installationId" TEXT,
    CONSTRAINT "GrowthEvent_installationId_fkey" FOREIGN KEY ("installationId") REFERENCES "ShopSession" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "GrowthEvent_eventTimestamp_idx" ON "GrowthEvent"("eventTimestamp");

-- CreateIndex
CREATE INDEX "GrowthEvent_installationId_idx" ON "GrowthEvent"("installationId");
