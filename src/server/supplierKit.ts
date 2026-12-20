import { createHash } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { asCSV, columns, parseCSV, fromCell } from "../domain/supplierCsv.ts";
import { validateSchedule, type Schedule } from "../domain/intelligence.ts";
import { assertInstalled, syncStatus } from "./coreSync.ts";
import { generateRecommendationsForShop } from "./supplyChain.ts";
import { withShopLifecycle } from "./shopLifecycle.ts";

type Input = {
  action: string;
  text?: string;
  mapping?: string[];
  digest?: string;
  accept?: boolean;
  supplierId?: string;
  schedule?: Schedule | null;
};
type Limits = {
  supplierLimit: number | null;
  skuLimit: number | null;
  allowed: Set<string> | null;
};
export class KitError extends Error {}
function reject(message: string): never {
  throw new KitError(message);
}
const key = (s: string) => s.normalize("NFKC").trim().toLowerCase();
const currencies = new Set(Intl.supportedValuesOf("currency"));
function read(text: string, mapping?: string[]) {
  const [header, ...rows] = parseCSV(text);
  const keys = mapping ?? header.map(key);
  if (
    !Array.isArray(keys) ||
    keys.length !== header.length ||
    new Set(keys).size !== keys.length ||
    !keys.includes("supplier_name") ||
    keys.some((x) => !columns.includes(x))
  )
    reject("Map every column once. Supplier name is required.");
  return rows.map((cells, i) => ({
    line: i + 2,
    valid: cells.length === keys.length,
    fields: Object.fromEntries(
      keys.map((k, j) => [k, fromCell(cells[j] ?? "").trim()]),
    ),
  }));
}
async function kit(
  tx: Prisma.TransactionClient,
  shop: string,
  input: Input,
  limits: Limits,
) {
  const suppliers = await tx.supplier.findMany({
    where: { shop, isActive: true },
    orderBy: { name: "asc" },
  });
  const variants = await tx.variantSnapshot.findMany({ where: { shop } });
  const mappings = await tx.supplierMapping.findMany({ where: { shop } });
  const visible = suppliers.slice(0, limits.supplierLimit ?? suppliers.length);
  const allowed = (id: string) => !limits.allowed || limits.allowed.has(id);
  if (input.action === "export") {
    const rows = visible.flatMap((s) => {
      const all = mappings.filter((m) => m.supplierId === s.id);
      const links = all.filter((m) => allowed(m.variantSnapshotId));
      return (links.length ? links : [null]).map((m) => [
        s.name,
        s.contactEmail,
        variants.find((v) => v.id === m?.variantSnapshotId)?.sku,
        s.leadTimeDays,
        s.moq,
        s.minimumOrderValue,
        s.currency,
        s.notes,
      ]);
    });
    return { csv: asCSV(rows), count: rows.length };
  }
  if (input.action === "schedule") {
    const s = visible.find((v) => v.id === input.supplierId);
    if (!s) reject("Select a visible supplier.");
    let schedule: string | null = null;
    if (input.schedule !== null) {
      try {
        schedule = JSON.stringify(validateSchedule(input.schedule!));
      } catch {
        reject("Use valid UTC date ranges and whole durations from 0 to 730.");
      }
    }
    await tx.supplier.update({ where: { id: s.id, shop }, data: { schedule } });
    return { saved: true };
  }
  if (!["preview", "commit"].includes(input.action))
    reject("Invalid operation");
  let rows: ReturnType<typeof read>;
  try {
    rows = read(input.text!, input.mapping);
  } catch (e) {
    reject((e as Error).message);
  }
  const names = new Map<string, string>(),
    emails = new Map<string, string>(),
    seen = new Set<string>();
  const results = [];
  const ids = new Map<string, string>();
  let adds = 0,
    links = 0;
  for (const { line, valid, fields: f } of rows) {
    const name = f.supplier_name,
      email = f.supplier_email || "",
      sku = f.sku || "",
      lead = f.lead_time_days,
      moq = f.moq,
      money = f.minimum_order_value,
      currency = f.currency?.toUpperCase();
    const group = key(name);
    const errors: string[] = [],
      conflicts: string[] = [];
    if (
      !valid ||
      !name ||
      name.length > 160 ||
      Object.values(f).some((v) => v.length > 4000 || v.includes("\uFFFD"))
    )
      errors.push("Invalid row length, encoding or name");
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
      errors.push("Invalid email");
    if (!/^\d+$/.test(lead || "") || Number(lead) < 1 || Number(lead) > 730)
      errors.push("Lead time must be 1–730 whole days");
    if (moq && (!/^\d+$/.test(moq) || +moq < 1 || +moq > 2147483647))
      errors.push("Invalid MOQ");
    if (
      (money || currency) &&
      (!/^\d{1,12}(\.\d{1,2})?$/.test(money || "") || !currencies.has(currency))
    )
      errors.push("Provide amount and ISO currency together");
    const found = suppliers.filter((s) => key(s.name) === group);
    const existing = found[0];
    if (found.length > 1 || (existing && !visible.includes(existing)))
      errors.push("Ambiguous or unavailable supplier");
    if (email) {
      const k = key(email);
      if (
        suppliers.some(
          (s) =>
            s.contactEmail &&
            key(s.contactEmail) === k &&
            key(s.name) !== group,
        ) ||
        (emails.has(k) && emails.get(k) !== group)
      )
        errors.push("Email belongs to another supplier");
      emails.set(k, group);
    }
    const matches = sku ? variants.filter((v) => v.sku?.trim() === sku) : [];
    const variant = matches[0];
    if (sku && (matches.length !== 1 || !allowed(variant.id)))
      errors.push("Missing, ambiguous or unavailable SKU");
    if (sku && seen.has(sku)) errors.push("Duplicate SKU in file");
    if (sku) seen.add(sku);
    const prior = mappings.find((m) => m.variantSnapshotId === variant?.id);
    if (variant && !prior) links++;
    if (prior && existing?.id !== prior.supplierId)
      conflicts.push(
        "Replace SKU supplier and reset supplier-specific mapping fields",
      );
    const fields = {
      name,
      leadTimeDays: Number(lead),
      ...(email ? { contactEmail: email } : {}),
      ...(moq ? { moq: +moq } : {}),
      ...(money && currency ? { minimumOrderValue: money, currency } : {}),
      ...(f.notes ? { notes: f.notes } : {}),
    };
    const signature = JSON.stringify(fields);
    if (names.has(group) && names.get(group) !== signature)
      errors.push("Different values for repeated supplier");
    const repeated = names.has(group);
    if (!existing && !repeated) adds++;
    names.set(group, signature);
    if (existing) {
      for (const [field, value] of Object.entries(fields))
        if (existing[field as keyof typeof existing] !== value)
          conflicts.push("Change " + field);
      if (
        prior &&
        prior.supplierId === existing.id &&
        (prior.factoryLeadTimeDays !== fields.leadTimeDays ||
          (moq && prior.moq !== Number(moq)))
      )
        conflicts.push("Replace SKU lead time / MOQ");
    }
    if (
      (limits.supplierLimit != null &&
        suppliers.length + adds > limits.supplierLimit) ||
      (limits.skuLimit != null && mappings.length + links > limits.skuLimit)
    )
      errors.push("Plan limit exceeded");
    results.push({
      line,
      name,
      sku,
      fields: f,
      action: repeated
        ? "Use same supplier"
        : existing
          ? "Match existing"
          : "Create",
      errors,
      conflicts,
    });
  }
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        shop,
        results,
        suppliers,
        mappings,
        variants.map((v) => [v.id, v.sku]),
      ]),
    )
    .digest("hex");
  if (input.action === "commit") {
    if (
      input.digest !== digest ||
      results.some((r) => r.errors.length) ||
      (results.some((r) => r.conflicts.length) && input.accept !== true)
    )
      reject("Review a fresh, valid preview and explicitly confirm conflicts.");
    for (const { fields: f } of rows) {
      const group = key(f.supplier_name);
      let supplierId = ids.get(group);
      if (!supplierId) {
        const existing = suppliers.find((s) => key(s.name) === group);
        const data = {
          name: f.supplier_name,
          leadTimeDays: Number(f.lead_time_days),
          ...(f.supplier_email ? { contactEmail: f.supplier_email } : {}),
          ...(f.moq ? { moq: +f.moq } : {}),
          ...(f.minimum_order_value
            ? {
                minimumOrderValue: f.minimum_order_value,
                currency: f.currency.toUpperCase(),
              }
            : {}),
          ...(f.notes ? { notes: f.notes } : {}),
        };
        const s = existing
          ? await tx.supplier.update({ where: { shop, id: existing.id }, data })
          : await tx.supplier.create({ data: { shop, ...data } });
        supplierId = s.id;
        ids.set(group, s.id);
      }
      if (f.sku) {
        const variantSnapshotId = variants.find(
          (v) => v.sku?.trim() === f.sku,
        )!.id;
        const prior = mappings.find(
          (m) => m.variantSnapshotId === variantSnapshotId,
        );
        const reset = prior && prior.supplierId !== supplierId;
        const data = {
          shop,
          supplierId,
          variantSnapshotId,
          factoryLeadTimeDays: +f.lead_time_days,
          ...(f.moq ? { moq: +f.moq } : reset ? { moq: null } : {}),
          ...(reset
            ? { supplierSku: null, notes: null, reorderBufferDays: 7 }
            : {}),
        };
        await tx.supplierMapping.upsert({
          where: { shop_variantSnapshotId: { shop, variantSnapshotId } },
          create: data,
          update: data,
        });
      }
    }
  }
  return { results, digest, committed: input.action === "commit" };
}
export async function transactKit(
  db: PrismaClient,
  shop: string,
  installed: string,
  input: Input,
  limits: Limits,
) {
  return withShopLifecycle(db, shop, () =>
    db.$transaction(
      async (tx) => {
        await assertInstalled(tx, shop, installed);
        const result = await kit(tx, shop, input, limits);
        if (input.action === "commit" || input.action === "schedule") {
          const status = await syncStatus(tx, shop);
          if (status.asOf && !status.stale)
            await generateRecommendationsForShop(shop, tx, status.asOf);
        }
        return result;
      },
      { timeout: 30000 },
    ),
  );
}
