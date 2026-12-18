"use server";

import { withOrgScope } from "@/lib/db-scope";
import { revalidatePath } from "@/lib/safe-revalidate";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db";
import { nextDocumentNumber } from "@/lib/erp/sequence";
import { materialRequests, materialRequestLines, items } from "@/db/schema";
import { authorizeErp, type ActionState } from "@/lib/erp/action-auth";
import { tryRecordAudit } from "@/lib/erp/audit";
import { bulkOp, type BulkOpResult } from "@/lib/erp/bulk-delete";

export type SaveState = ActionState & { id?: string; number?: string };

const schema = z.object({
  date: z.string().min(1, "التاريخ مطلوب"),
  notes: z.string().optional(),
  lines: z.array(z.object({ itemId: z.string().min(1), quantity: z.coerce.number().positive() })).min(1, "أضف بنداً واحداً على الأقل"),
});

/** Create a purchase requisition (internal request for items) as DRAFT. */
export async function createMaterialRequestAction(input: unknown): Promise<SaveState> {
  const auth = await authorizeErp("purchases.create");
  if ("error" in auth) return auth;
  return withOrgScope(auth.orgId, false, async () => {
    const parsed = schema.safeParse(input);
    if (!parsed.success) return { error: parsed.error.issues[0].message };
    const { date, notes, lines } = parsed.data;

    const ids = [...new Set(lines.map((l) => l.itemId))];
    const found = await db.select({ id: items.id }).from(items).where(and(eq(items.organizationId, auth.orgId)));
    const valid = new Set(found.map((f) => f.id));
    if (ids.some((id) => !valid.has(id))) return { error: "صنف غير موجود في هذه المؤسسة" };

    const d = new Date(date);
    try {
      const created = await db.transaction(async (tx) => {
        const number = await nextDocumentNumber(tx, auth.orgId, "MR", d.getFullYear());
        const [mr] = await tx.insert(materialRequests).values({
          organizationId: auth.orgId, number, date: d, status: "DRAFT", requestedBy: auth.userId, notes: notes || null,
        }).returning({ id: materialRequests.id });
        await tx.insert(materialRequestLines).values(lines.map((l) => ({
          materialRequestId: mr.id, itemId: l.itemId, quantity: String(l.quantity),
        })));
        return { id: mr.id, number };
      });
      await tryRecordAudit({ orgId: auth.orgId, userId: auth.userId, action: "CREATE", entityType: "MATERIAL_REQUEST", entityId: created.id, summary: "إنشاء طلب مواد (مسودة)" });
      revalidatePath("/purchases/requisitions");
      return { ok: true, id: created.id, number: created.number };
    } catch (e) {
      return { error: e instanceof Error ? e.message : "تعذّر الحفظ" };
    }
  });
}

/** Edit a DRAFT requisition in place: replace its lines + header, keep the number.
 *  Only DRAFT is editable. */
export async function updateMaterialRequestAction(id: string, input: unknown): Promise<SaveState> {
  const auth = await authorizeErp("purchases.create");
  if ("error" in auth) return auth;
  return withOrgScope(auth.orgId, false, async () => {
    const parsed = schema.safeParse(input);
    if (!parsed.success) return { error: parsed.error.issues[0].message };
    const { date, notes, lines } = parsed.data;

    const [mr] = await db.select({ status: materialRequests.status, number: materialRequests.number }).from(materialRequests)
      .where(and(eq(materialRequests.id, id), eq(materialRequests.organizationId, auth.orgId))).limit(1);
    if (!mr) return { error: "الطلب غير موجود" };
    if (mr.status !== "DRAFT") return { error: "لا يمكن تعديل طلب معتمد" };

    const found = await db.select({ id: items.id }).from(items).where(eq(items.organizationId, auth.orgId));
    const valid = new Set(found.map((f) => f.id));
    if ([...new Set(lines.map((l) => l.itemId))].some((iid) => !valid.has(iid))) return { error: "صنف غير موجود في هذه المؤسسة" };

    try {
      await db.transaction(async (tx) => {
        // Re-check the status under a row lock: approval can land between the read above
        // and here, and the PO converted from it would carry lines nobody approved.
        const [live] = await tx.select({ status: materialRequests.status }).from(materialRequests)
          .where(and(eq(materialRequests.id, id), eq(materialRequests.organizationId, auth.orgId))).limit(1).for("update");
        if (live?.status !== "DRAFT") throw new Error("لا يمكن تعديل طلب معتمد");
        await tx.update(materialRequests).set({ date: new Date(date), notes: notes || null, updatedAt: new Date() })
          .where(and(eq(materialRequests.id, id), eq(materialRequests.organizationId, auth.orgId)));
        await tx.delete(materialRequestLines).where(eq(materialRequestLines.materialRequestId, id));
        await tx.insert(materialRequestLines).values(lines.map((l) => ({ materialRequestId: id, itemId: l.itemId, quantity: String(l.quantity) })));
      });
      await tryRecordAudit({ orgId: auth.orgId, userId: auth.userId, action: "UPDATE", entityType: "MATERIAL_REQUEST", entityId: id, summary: "تعديل طلب مواد (مسودة)" });
      revalidatePath("/purchases/requisitions");
      revalidatePath(`/purchases/requisitions/${mr.number}`);
      return { ok: true, id, number: mr.number };
    } catch (e) {
      return { error: e instanceof Error ? e.message : "تعذّر حفظ التعديل" };
    }
  });
}

/** Approve a DRAFT requisition (makes it ready to convert to a PO). */
export async function approveMaterialRequestAction(id: string): Promise<ActionState> {
  const auth = await authorizeErp("purchases.confirm");
  if ("error" in auth) return auth;
  return withOrgScope(auth.orgId, false, async () => {
    const [mr] = await db.select({ status: materialRequests.status, number: materialRequests.number }).from(materialRequests)
      .where(and(eq(materialRequests.id, id), eq(materialRequests.organizationId, auth.orgId))).limit(1);
    if (!mr) return { error: "الطلب غير موجود" };
    if (mr.status !== "DRAFT") return { error: "الطلب معتمد بالفعل" };
    const done = await db.update(materialRequests).set({ status: "APPROVED", approvedBy: auth.userId, updatedAt: new Date() })
      .where(and(eq(materialRequests.id, id), eq(materialRequests.organizationId, auth.orgId), eq(materialRequests.status, "DRAFT")))
      .returning({ id: materialRequests.id });
    if (!done.length) return { error: "تغيّرت حالة الطلب — حدّث الصفحة" };
    revalidatePath("/purchases/requisitions");
    revalidatePath(`/purchases/requisitions/${mr.number}`);
    return { ok: true };
  });
}

/**
 * Cancel an APPROVED requisition that won't be ordered — kept (not deleted) so the
 * approval trail survives. Once it raised a purchase order, cancel that order instead.
 */
export async function cancelMaterialRequestAction(id: string): Promise<ActionState> {
  const auth = await authorizeErp("purchases.confirm");
  if ("error" in auth) return auth;
  return withOrgScope(auth.orgId, false, async () => {
    const [mr] = await db.select({ status: materialRequests.status, number: materialRequests.number }).from(materialRequests)
      .where(and(eq(materialRequests.id, id), eq(materialRequests.organizationId, auth.orgId))).limit(1);
    if (!mr) return { error: "الطلب غير موجود" };
    if (mr.status === "DRAFT") return { error: "المسودة تُحذف مباشرة — لا تحتاج إلغاء" };
    if (mr.status === "CANCELLED") return { error: "الطلب ملغي بالفعل" };
    if (mr.status === "ORDERED") return { error: "الطلب اتحوّل لأمر شراء — ألغِ أمر الشراء بدلاً منه" };
    const done = await db.update(materialRequests).set({ status: "CANCELLED", updatedAt: new Date() })
      .where(and(eq(materialRequests.id, id), eq(materialRequests.organizationId, auth.orgId), eq(materialRequests.status, "APPROVED")))
      .returning({ id: materialRequests.id });
    if (!done.length) return { error: "تغيّرت حالة الطلب — حدّث الصفحة" };
    await tryRecordAudit({ orgId: auth.orgId, userId: auth.userId, action: "CANCEL", entityType: "MATERIAL_REQUEST", entityId: id, entityNumber: mr.number, summary: `إلغاء طلب شراء داخلي ${mr.number}` });
    revalidatePath("/purchases/requisitions");
    revalidatePath(`/purchases/requisitions/${mr.number}`);
    return { ok: true };
  });
}

/** Delete a DRAFT requisition. */
export async function deleteMaterialRequestAction(id: string): Promise<ActionState> {
  const auth = await authorizeErp("purchases.create");
  if ("error" in auth) return auth;
  return withOrgScope(auth.orgId, false, async () => {
    const [mr] = await db.select({ status: materialRequests.status }).from(materialRequests)
      .where(and(eq(materialRequests.id, id), eq(materialRequests.organizationId, auth.orgId))).limit(1);
    if (!mr) return { error: "الطلب غير موجود" };
    if (mr.status === "APPROVED" || mr.status === "ORDERED") return { error: "لا يمكن حذف طلب معتمد" };
    const gone = await db.delete(materialRequests)
      .where(and(eq(materialRequests.id, id), eq(materialRequests.organizationId, auth.orgId), eq(materialRequests.status, mr.status)))
      .returning({ id: materialRequests.id });
    if (!gone.length) return { error: "تغيّرت حالة الطلب — حدّث الصفحة" };
    revalidatePath("/purchases/requisitions");
    return { ok: true };
  });
}

/** Bulk approve(DRAFT)/delete material requests; ineligible rows are skipped. */
export async function bulkMaterialRequestsAction(op: "approve" | "delete", ids: string[]): Promise<BulkOpResult> {
  return bulkOp(ids, op === "approve" ? approveMaterialRequestAction : deleteMaterialRequestAction);
}
