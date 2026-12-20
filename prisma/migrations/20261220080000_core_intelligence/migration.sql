BEGIN IMMEDIATE;
-- AlterTable
ALTER TABLE "Supplier" ADD COLUMN "currency" TEXT;
ALTER TABLE "Supplier" ADD COLUMN "minimumOrderValue" TEXT;
ALTER TABLE "Supplier" ADD COLUMN "schedule" TEXT;

-- AlterTable
ALTER TABLE "SalesVelocity" ADD COLUMN "rateDetails" TEXT;

-- AlterTable
ALTER TABLE "Recommendation" ADD COLUMN "scheduleDetails" TEXT;

-- CreateTable
CREATE TABLE "SyncRun" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "shop" TEXT NOT NULL,
    "trigger" TEXT NOT NULL,
    "startedAt" DATETIME NOT NULL,
    "finishedAt" DATETIME,
    "status" TEXT NOT NULL,
    "errorCode" TEXT,
    "nextAttemptAt" DATETIME,
    "orderCount" INTEGER NOT NULL DEFAULT 0,
    "productCount" INTEGER NOT NULL DEFAULT 0,
    "fromDate" TEXT
);

-- CreateTable
CREATE TABLE "DailySkuSales" (
    "shop" TEXT NOT NULL,
    "shopifyVariantId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "unitsSold" INTEGER NOT NULL,
    "returns" INTEGER NOT NULL,
    "dataCompleteness" TEXT NOT NULL,
    "sourceUpdatedAt" DATETIME NOT NULL,

    PRIMARY KEY ("shop", "shopifyVariantId", "date")
);

-- CreateTable
CREATE TABLE "InventoryObservation" (
    "shop" TEXT NOT NULL,
    "shopifyVariantId" TEXT NOT NULL,
    "observedAt" DATETIME NOT NULL,
    "availableQuantity" INTEGER,
    "observationStatus" TEXT NOT NULL,

    PRIMARY KEY ("shop", "shopifyVariantId", "observedAt")
);

ALTER TABLE "VariantSnapshot" ADD COLUMN "inventoryKnown" BOOLEAN NOT NULL DEFAULT false;

-- CreateIndex
CREATE INDEX "SyncRun_shop_startedAt_idx" ON "SyncRun"("shop", "startedAt");

-- CreateIndex
CREATE INDEX "DailySkuSales_shop_date_idx" ON "DailySkuSales"("shop", "date");

-- CreateIndex
CREATE INDEX "InventoryObservation_shop_observedAt_idx" ON "InventoryObservation"("shop", "observedAt");

COMMIT;
