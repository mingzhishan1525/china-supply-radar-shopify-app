-- Purely additive migration for activation observability on AppEvent.
-- Keeps existing Shop, ShopSession, GrowthEvent, and AppEvent rows intact.
ALTER TABLE "AppEvent" ADD COLUMN "dedupeKey" TEXT;
ALTER TABLE "AppEvent" ADD COLUMN "isTest" BOOLEAN NOT NULL DEFAULT false;

-- CreateIndex
CREATE UNIQUE INDEX "AppEvent_shopId_dedupeKey_key" ON "AppEvent"("shopId", "dedupeKey");

-- CreateIndex
CREATE INDEX "AppEvent_shopId_eventName_createdAt_idx" ON "AppEvent"("shopId", "eventName", "createdAt");

-- CreateIndex
CREATE INDEX "AppEvent_eventName_isTest_createdAt_idx" ON "AppEvent"("eventName", "isTest", "createdAt");
