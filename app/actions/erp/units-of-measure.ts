"use server";

import { and, asc, eq, isNotNull } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db";
import { withOrgScope } from "@/lib/db-scope";
import { revalidatePath } from "@/lib/safe-revalidate";
import { itemUnits, items, unitsOfMeasure } from "@/db/schema";
import { authorizeErp, type ActionState } from "@/lib/erp/action-auth";
import { recordAudit } from "@/lib/erp/audit";
import { normalizeUnitName, uniqueUnitCode, unitCodeSeed } from "@/lib/erp/units-of-measure";

const nameSchema = z.string().trim().min(1, "اسم الوحدة مطلوب").max(40, "اسم الوحدة طويل جداً");

const createSchema = z.object({
  nameAr: nameSchema,
  nameEn: z.string().trim().max(40, "الاسم الإنجليزي طويل جداً").optional(),
  code: z.string().trim().max(10, "الكود طويل جداً").optional(),
});

const updateSchema = z.object({
  id: z.string().min(1),
  nameAr: nameSchema,
  nameEn: z.string().trim().max(40, "الاسم الإنجليزي طويل جداً"),
});

const activeSchema = z.object({ id: z.string().min(1), active: z.boolean() });

function invalidateUnitPickers() {
  revalidatePath("/settings/units");
  revalidatePath("/inventory/items");
}

export type UnitOfMeasureRow = {
  id: string;
  code: string;
  nameAr: string;
  nameEn: string;
  isActive: boolean;
  itemCount: number;
};

/** All organization units, including inactive ones, and the items that use each unit. */
export async function listUnitsOfMeasureAction(): Promise<ActionState & { units?: UnitOfMeasureRow[] }> {
  const auth = await authorizeErp("inventory.view");
  if ("error" in auth) return auth;

  return withOrgScope(auth.orgId, false, async () => {
    const [unitRows, itemUnitRows, baseUnitRows] = await Promise.all([
      db.select({
        id: unitsOfMeasure.id,
        code: unitsOfMeasure.code,
        nameAr: unitsOfMeasure.nameAr,
        nameEn: unitsOfMeasure.nameEn,
        isActive: unitsOfMeasure.isActive,
      }).from(unitsOfMeasure)
        .where(eq(unitsOfMeasure.organizationId, auth.orgId))
        .orderBy(asc(unitsOfMeasure.nameAr)),
      db.select({ uomId: itemUnits.uomId, itemId: itemUnits.itemId }).from(itemUnits)
        .where(eq(itemUnits.organizationId, auth.orgId)),
      db.select({ uomId: items.uomId, itemId: items.id }).from(items)
        .where(and(eq(items.organizationId, auth.orgId), isNotNull(items.uomId))),
    ]);

    const itemIdsByUnit = new Map<string, Set<string>>();
    for (const row of [...itemUnitRows, ...baseUnitRows]) {
      if (!row.uomId) continue;
      const ids = itemIdsByUnit.get(row.uomId) ?? new Set<string>();
      ids.add(row.itemId);
      itemIdsByUnit.set(row.uomId, ids);
    }

    return {
      ok: true,
      units: unitRows
        .map((unit) => ({ ...unit, itemCount: itemIdsByUnit.get(unit.id)?.size ?? 0 }))
        .sort((a, b) => Number(b.isActive) - Number(a.isActive) || a.nameAr.localeCompare(b.nameAr, "ar")),
    };
  });
}

export async function createUnitOfMeasureAction(
  input: z.input<typeof createSchema>,
): Promise<ActionState & { id?: string; label?: string }> {
  const auth = await authorizeErp("inventory.edit");
  if ("error" in auth) return auth;

  const parsed = createSchema.safeParse(input);
  if (!parsed.success) return { error: parsed.error.issues[0].message };
  const { nameAr } = parsed.data;
  const nameEn = parsed.data.nameEn || nameAr;

  return withOrgScope(auth.orgId, false, async () => {
    const existing = await db.select({ id: unitsOfMeasure.id, code: unitsOfMeasure.code, nameAr: unitsOfMeasure.nameAr })
      .from(unitsOfMeasure)
      .where(eq(unitsOfMeasure.organizationId, auth.orgId));
    if (existing.some((unit) => normalizeUnitName(unit.nameAr) === normalizeUnitName(nameAr))) {
      return { error: "الوحدة دي موجودة بالفعل" };
    }

    const requestedCode = parsed.data.code?.toUpperCase() ?? "";
    const code = requestedCode || uniqueUnitCode(unitCodeSeed(nameEn, nameAr), existing.map((unit) => unit.code));
    if (!/^[A-Z0-9-]{1,10}$/.test(code)) return { error: "الكود لازم يكون حروف إنجليزية أو أرقام" };
    if (existing.some((unit) => unit.code.toUpperCase() === code)) return { error: "الكود مستخدم مسبقاً" };

    try {
      const [unit] = await db.transaction(async (tx) => {
        const created = await tx.insert(unitsOfMeasure).values({
          organizationId: auth.orgId, code, nameAr, nameEn,
        }).returning({ id: unitsOfMeasure.id, nameAr: unitsOfMeasure.nameAr });
        await recordAudit(tx, {
          orgId: auth.orgId, userId: auth.userId, action: "CREATE", entityType: "UNIT_OF_MEASURE",
          entityId: created[0].id, entityNumber: code, summary: `إنشاء وحدة قياس ${nameAr}`,
        });
        return created;
      });
      invalidateUnitPickers();
      return { ok: true, id: unit.id, label: unit.nameAr };
    } catch (error) {
      return { error: error instanceof Error && error.message.includes("unique") ? "الكود مستخدم مسبقاً" : "تعذّر حفظ الوحدة" };
    }
  });
}

export async function updateUnitOfMeasureAction(input: z.input<typeof updateSchema>): Promise<ActionState> {
  const auth = await authorizeErp("inventory.edit");
  if ("error" in auth) return auth;

  const parsed = updateSchema.safeParse(input);
  if (!parsed.success) return { error: parsed.error.issues[0].message };

  return withOrgScope(auth.orgId, false, async () => {
    const [unitRows, duplicates] = await Promise.all([
      db.select({ id: unitsOfMeasure.id, code: unitsOfMeasure.code }).from(unitsOfMeasure)
        .where(and(eq(unitsOfMeasure.id, parsed.data.id), eq(unitsOfMeasure.organizationId, auth.orgId))).limit(1),
      db.select({ id: unitsOfMeasure.id, nameAr: unitsOfMeasure.nameAr }).from(unitsOfMeasure)
        .where(eq(unitsOfMeasure.organizationId, auth.orgId)),
    ]);
    const unit = unitRows[0];
    if (!unit) return { error: "الوحدة غير موجودة" };
    if (duplicates.some((other) => other.id !== unit.id && normalizeUnitName(other.nameAr) === normalizeUnitName(parsed.data.nameAr))) {
      return { error: "الوحدة دي موجودة بالفعل" };
    }

    await db.transaction(async (tx) => {
      await tx.update(unitsOfMeasure).set({ nameAr: parsed.data.nameAr, nameEn: parsed.data.nameEn })
        .where(and(eq(unitsOfMeasure.id, unit.id), eq(unitsOfMeasure.organizationId, auth.orgId)));
      await recordAudit(tx, {
        orgId: auth.orgId, userId: auth.userId, action: "UPDATE", entityType: "UNIT_OF_MEASURE",
        entityId: unit.id, entityNumber: unit.code, summary: `تعديل وحدة قياس ${parsed.data.nameAr}`,
      });
    });
    invalidateUnitPickers();
    return { ok: true };
  });
}

export async function setUnitOfMeasureActiveAction(input: z.input<typeof activeSchema>): Promise<ActionState> {
  const auth = await authorizeErp("inventory.edit");
  if ("error" in auth) return auth;

  const parsed = activeSchema.safeParse(input);
  if (!parsed.success) return { error: parsed.error.issues[0].message };

  return withOrgScope(auth.orgId, false, async () => {
    const [unit] = await db.select({ id: unitsOfMeasure.id, code: unitsOfMeasure.code, nameAr: unitsOfMeasure.nameAr })
      .from(unitsOfMeasure)
      .where(and(eq(unitsOfMeasure.id, parsed.data.id), eq(unitsOfMeasure.organizationId, auth.orgId))).limit(1);
    if (!unit) return { error: "الوحدة غير موجودة" };

    if (!parsed.data.active) {
      const [baseUse] = await db.select({ id: items.id }).from(items)
        .where(and(eq(items.organizationId, auth.orgId), eq(items.uomId, unit.id))).limit(1);
      const [baseItemUnit] = await db.select({ id: itemUnits.id }).from(itemUnits)
        .where(and(
          eq(itemUnits.organizationId, auth.orgId),
          eq(itemUnits.uomId, unit.id),
          eq(itemUnits.isBase, true),
        )).limit(1);
      if (baseUse || baseItemUnit) return { error: "الوحدة دي أساسية لأصناف — مش ممكن توقفها" };
    }

    await db.transaction(async (tx) => {
      await tx.update(unitsOfMeasure).set({ isActive: parsed.data.active })
        .where(and(eq(unitsOfMeasure.id, unit.id), eq(unitsOfMeasure.organizationId, auth.orgId)));
      await recordAudit(tx, {
        orgId: auth.orgId, userId: auth.userId, action: "UPDATE", entityType: "UNIT_OF_MEASURE",
        entityId: unit.id, entityNumber: unit.code,
        summary: `${parsed.data.active ? "تفعيل" : "إيقاف"} وحدة قياس ${unit.nameAr}`,
        metadata: { isActive: parsed.data.active },
      });
    });
    invalidateUnitPickers();
    return { ok: true };
  });
}
