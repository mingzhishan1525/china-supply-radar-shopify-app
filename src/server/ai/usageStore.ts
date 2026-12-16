export type AiUsageStatus = "success" | "timeout" | "error" | "validation_failed";

export type AiFeatureName = "inventory_diagnosis" | "weekly_brief";

export type AiUsageEntry = {
  id?: string;
  shop: string;
  feature: AiFeatureName;
  plan: string;
  billingMonth: string;
  provider: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  status: AiUsageStatus;
  latencyMs: number;
  errorCode?: string | null;
  createdAt?: Date | string;
};

export type AiUsageStore = {
  countMonthlySuccessfulCalls(shop: string, billingMonth: string): Promise<number>;
  sumMonthlyEstimatedCostUsd(shop: string, billingMonth: string): Promise<number>;
  recordUsage(entry: AiUsageEntry): Promise<AiUsageEntry>;
  deleteMany(args: { where: { shop: string } }): Promise<{ count: number }>;
};

export type PrismaAiUsageDelegate = {
  count(args: { where: { shop: string; billingMonth: string; status: string } }): Promise<number>;
  findMany(args: { where: { shop: string; billingMonth: string; status?: string }; select?: { estimatedCostUsd: true } }): Promise<Array<{ estimatedCostUsd: number }>>;
  create(args: { data: Omit<AiUsageEntry, "id" | "createdAt"> }): Promise<unknown>;
  deleteMany(args: { where: { shop: string } }): Promise<{ count: number }>;
};

export function currentBillingMonthUtc(now = new Date()): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

export class PrismaAiUsageStore implements AiUsageStore {
  private readonly delegate: PrismaAiUsageDelegate;

  constructor(prisma: { aiUsageLog: PrismaAiUsageDelegate }) {
    this.delegate = prisma.aiUsageLog;
  }

  async countMonthlySuccessfulCalls(shop: string, billingMonth: string): Promise<number> {
    return this.delegate.count({
      where: { shop, billingMonth, status: "success" },
    });
  }

  async sumMonthlyEstimatedCostUsd(shop: string, billingMonth: string): Promise<number> {
    const rows = await this.delegate.findMany({
      where: { shop, billingMonth, status: "success" },
      select: { estimatedCostUsd: true },
    });
    return Number(rows.reduce((sum, row) => sum + (row.estimatedCostUsd || 0), 0).toFixed(6));
  }

  async recordUsage(entry: AiUsageEntry): Promise<AiUsageEntry> {
    await this.delegate.create({
      data: {
        shop: entry.shop,
        feature: entry.feature,
        plan: entry.plan,
        billingMonth: entry.billingMonth,
        provider: entry.provider,
        model: entry.model,
        promptTokens: entry.promptTokens,
        completionTokens: entry.completionTokens,
        totalTokens: entry.totalTokens,
        estimatedCostUsd: entry.estimatedCostUsd,
        status: entry.status,
        latencyMs: entry.latencyMs,
        errorCode: entry.errorCode ?? null,
      },
    });
    return entry;
  }

  async deleteMany(args: { where: { shop: string } }): Promise<{ count: number }> {
    return this.delegate.deleteMany(args);
  }
}

export class MemoryAiUsageStore implements AiUsageStore {
  private readonly rows: AiUsageEntry[] = [];

  async countMonthlySuccessfulCalls(shop: string, billingMonth: string): Promise<number> {
    return this.rows.filter(
      (row) => row.shop === shop && row.billingMonth === billingMonth && row.status === "success",
    ).length;
  }

  async sumMonthlyEstimatedCostUsd(shop: string, billingMonth: string): Promise<number> {
    const total = this.rows
      .filter((row) => row.shop === shop && row.billingMonth === billingMonth && row.status === "success")
      .reduce((sum, row) => sum + row.estimatedCostUsd, 0);
    return Number(total.toFixed(6));
  }

  async recordUsage(entry: AiUsageEntry): Promise<AiUsageEntry> {
    const saved: AiUsageEntry = {
      ...entry,
      id: `ai_usage_${this.rows.length + 1}`,
      createdAt: new Date().toISOString(),
    };
    this.rows.push(saved);
    return saved;
  }

  async deleteMany(args: { where: { shop: string } }): Promise<{ count: number }> {
    const before = this.rows.length;
    for (let i = this.rows.length - 1; i >= 0; i -= 1) {
      if (this.rows[i].shop === args.where.shop) {
        this.rows.splice(i, 1);
      }
    }
    return { count: before - this.rows.length };
  }

  listAll(): AiUsageEntry[] {
    return [...this.rows];
  }
}
