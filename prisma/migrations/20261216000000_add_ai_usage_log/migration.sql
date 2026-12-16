-- CreateTable
CREATE TABLE "AiUsageLog" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "shop" TEXT NOT NULL,
    "feature" TEXT NOT NULL,
    "plan" TEXT NOT NULL,
    "billingMonth" TEXT NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'aimarch',
    "model" TEXT NOT NULL,
    "promptTokens" INTEGER NOT NULL DEFAULT 0,
    "completionTokens" INTEGER NOT NULL DEFAULT 0,
    "totalTokens" INTEGER NOT NULL DEFAULT 0,
    "estimatedCostUsd" REAL NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL,
    "latencyMs" INTEGER NOT NULL DEFAULT 0,
    "errorCode" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateIndex
CREATE INDEX "AiUsageLog_shop_billingMonth_status_idx" ON "AiUsageLog"("shop", "billingMonth", "status");

-- CreateIndex
CREATE INDEX "AiUsageLog_shop_createdAt_idx" ON "AiUsageLog"("shop", "createdAt");
