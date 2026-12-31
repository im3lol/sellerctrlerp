"use server";

import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { revalidatePath } from "@/lib/safe-revalidate";
import { withErpAction } from "@/lib/erp/action-auth";
import { db } from "@/lib/db";
import { manualExpenses } from "@/db/schema";
import { pnlAccounts } from "@/lib/erp/account-pnl/pnl";

/** Manual expenses for the platforms' P&L: one platform, or none = split equally between the platforms. */
type Result = { ok: true } | { error: string };

const schema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "التاريخ مطلوب"),
  amount: z.coerce.number().finite().refine((v) => v !== 0, "المبلغ لازم يكون أكبر أو أقل من صفر"),
  channel: z.string().trim().max(40).nullish(),
  description: z.string().trim().max(500).default(""),
});

export async function addManualExpenseAction(input: unknown): Promise<Result> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) return { error: parsed.error.issues[0].message };
  const r = await withErpAction("accounting.create", async ({ orgId, userId }) => {
    const channel = parsed.data.channel ? parsed.data.channel.toUpperCase() : null;
    if (channel && !(await pnlAccounts(orgId)).some((a) => a.code === channel)) return { error: "المنصة دي مش موجودة في الشركة" };
    await db.insert(manualExpenses).values({
      organizationId: orgId, date: parsed.data.date, amount: parsed.data.amount.toFixed(2), channel,
      description: parsed.data.description, createdBy: userId,
    });
    return { ok: true as const };
  }, "marketplace");
  if ("ok" in r) revalidatePath("/sales/reports/account-pnl");
  return r as Result;
}

export async function deleteManualExpenseAction(id: string): Promise<Result> {
  const r = await withErpAction("accounting.create", async ({ orgId }) => {
    const gone = await db.delete(manualExpenses).where(and(eq(manualExpenses.organizationId, orgId), eq(manualExpenses.id, String(id))))
      .returning({ id: manualExpenses.id });
    return gone.length ? { ok: true as const } : { error: "المصروف مش موجود" };
  }, "marketplace");
  if ("ok" in r) revalidatePath("/sales/reports/account-pnl");
  return r as Result;
}
