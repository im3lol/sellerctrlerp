"use server";

import { withOrgScope } from "@/lib/db-scope";
import { and, eq, inArray, isNull, like, lte, or, sql } from "drizzle-orm";
import { round2 } from "@/lib/erp/money";
import { revalidatePath } from "@/lib/safe-revalidate";
import { db } from "@/lib/db";
import { requireErpModule } from "@/lib/erp/org";
import { fixedAssets, assetDepreciationLines, accounts, journalEntries } from "@/db/schema";
import { authorizeErp, type ActionState } from "@/lib/erp/action-auth";
import { postEntry, reverseEntry, cancellationDate } from "@/lib/erp/posting";
import { recordAudit } from "@/lib/erp/audit";
import { resolveAccountIds } from "@/lib/erp/accounting-config";
import { buildDisposalLines } from "@/lib/erp/asset-disposal";
import { planAssetAcquisition, type AssetAcquisition } from "@/lib/erp/asset-acquisition";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
/* ── Create asset ──────────────────────────────────────────── */
export async function createAssetAction(input: {
  code: string;
  nameAr: string;
  category: string;
  purchaseDate: string;
  purchaseCost: number;
  salvageValue?: number;
  usefulLifeYears: number;
  glAssetAccountId?: string;
  glAccumDeprecAccountId?: string;
  glDeprecExpenseAccountId?: string;
  /** Defaults to EXISTING — the register-only behaviour this action always had. */
  acquisition?: AssetAcquisition;
  /** Cash/bank/payable credited when capitalizing. Required for CAPITALIZE. */
  fundingAccountId?: string;
  notes?: string;
}): Promise<ActionState & { id?: string }> {
  const { orgId, userId, can } = await requireErpModule("accounting.create");

  return withOrgScope(orgId, false, async () => {
    const cost = input.purchaseCost;
    const salvage = input.salvageValue ?? 0;
    const acquisition: AssetAcquisition = input.acquisition ?? "EXISTING";

    // Validate — a zero/negative life divides to Infinity (∞/NaN in the UI) and an
    // invalid date throws on insert into the NOT NULL timestamp column.
    if (!(input.usefulLifeYears > 0)) return { error: "العمر الإنتاجي يجب أن يكون أكبر من صفر" };
    const purchaseDate = new Date(input.purchaseDate);
    if (Number.isNaN(purchaseDate.getTime())) return { error: "تاريخ الشراء غير صالح" };
    if (!(cost >= 0)) return { error: "تكلفة الشراء غير صالحة" };
    if (salvage < 0 || salvage > cost) return { error: "قيمة الخردة يجب أن تكون بين صفر والتكلفة" };

    const plan = planAssetAcquisition({
      acquisition,
      cost,
      glAssetAccountId: input.glAssetAccountId,
      fundingAccountId: input.fundingAccountId,
      canPost: can("accounting.post"),
    });
    if ("error" in plan) return plan;

    try {
      const id = await db.transaction(async (tx) => {
        const [row] = await tx.insert(fixedAssets).values({
          organizationId: orgId,
          code: input.code.trim(),
          nameAr: input.nameAr.trim(),
          category: input.category,
          purchaseDate,
          purchaseCost: String(cost),
          salvageValue: String(salvage),
          usefulLifeYears: input.usefulLifeYears,
          netBookValue: String(cost),
          glAssetAccountId: input.glAssetAccountId || null,
          glAccumDeprecAccountId: input.glAccumDeprecAccountId || null,
          glDeprecExpenseAccountId: input.glDeprecExpenseAccountId || null,
          notes: input.notes?.trim() || null,
        }).returning({ id: fixedAssets.id });

        if (plan.post) {
          await postEntry(tx, {
            orgId,
            userId,
            sourceType: "ASSET_ACQUISITION",
            sourceId: row.id,
            date: purchaseDate,
            description: `اقتناء أصل: ${input.nameAr.trim()} (${input.code.trim()})`,
            journalType: "GENERAL",
            lines: [
              { accountId: plan.assetAccountId, debit: plan.cost, credit: 0, description: input.nameAr.trim() },
              { accountId: plan.fundingAccountId, debit: 0, credit: plan.cost, description: `سداد ثمن ${input.nameAr.trim()}` },
            ],
          });
        }
        return row.id;
      });

      revalidatePath("/accounting/assets");
      revalidatePath("/accounting/journal");
      return { ok: true, id };
    } catch (e) {
      return { error: e instanceof Error ? e.message : "تعذّر حفظ الأصل" };
    }
  });
}

/**
 * A source id no earlier (reversed) entry holds. The ledger keeps one entry per
 * (source type, source id), and a reversed entry stays in the books — so posting the
 * same month's depreciation (or the same asset's disposal) again after an undo needs
 * its own id: the base id first, then base#2, base#3…
 */
async function freshSourceId(tx: Tx, orgId: string, sourceType: string, base: string): Promise<string> {
  const taken = await tx.select({ id: journalEntries.sourceId }).from(journalEntries)
    .where(and(eq(journalEntries.organizationId, orgId), eq(journalEntries.sourceType, sourceType),
      or(eq(journalEntries.sourceId, base), like(journalEntries.sourceId, `${base}#%`))));
  return taken.length ? `${base}#${taken.length + 1}` : base;
}

/** Live (posted, not reversed) entries of a source type for this base id or its re-posts. */
async function liveEntries(tx: Tx, orgId: string, sourceType: string, base: string) {
  return tx.select({ id: journalEntries.id, date: journalEntries.date }).from(journalEntries)
    .where(and(eq(journalEntries.organizationId, orgId), eq(journalEntries.sourceType, sourceType),
      eq(journalEntries.status, "POSTED"), isNull(journalEntries.reversedById),
      or(eq(journalEntries.sourceId, base), like(journalEntries.sourceId, `${base}#%`))));
}

/* ── Post depreciation for one period ─────────────────────── */
export async function postMonthlyDepreciationAction(input: {
  year: number;
  month: number; // 1-12
}): Promise<ActionState & { count?: number; skipped?: string[] }> {
  const auth = await authorizeErp("accounting.post");
  if ("error" in auth) return auth;
  const { orgId, userId } = auth;
  return withOrgScope(orgId, false, async () => {
    const { year, month } = input;

    // Find all ACTIVE assets for this org with at least one GL account linked
    const assets = await db
      .select()
      .from(fixedAssets)
      .where(
        and(
          eq(fixedAssets.organizationId, orgId),
          eq(fixedAssets.status, "ACTIVE"),
          lte(fixedAssets.purchaseDate, new Date(year, month, 0)), // purchased before end of period
        ),
      );

    if (!assets.length) return { ok: true, count: 0 };

    let posted = 0;
    /** Assets whose GL accounts are half-configured — reported, not silently dropped. */
    const skipped: string[] = [];

    await db.transaction(async (tx) => {
      for (const asset of assets) {
        const alreadyPosted = await tx
          .select({ id: assetDepreciationLines.id })
          .from(assetDepreciationLines)
          .where(
            and(
              eq(assetDepreciationLines.assetId, asset.id),
              eq(assetDepreciationLines.periodYear, year),
              eq(assetDepreciationLines.periodMonth, month),
            ),
          )
          .limit(1);
        if (alreadyPosted.length) continue;

        const annual = (Number(asset.purchaseCost) - Number(asset.salvageValue)) / asset.usefulLifeYears;
        const monthly = round2(annual / 12);
        if (monthly <= 0) continue;

        // Cap at remaining depreciable amount
        const remaining = Number(asset.purchaseCost) - Number(asset.salvageValue) - Number(asset.accumulatedDepreciation);
        if (remaining <= 0) {
          await tx.update(fixedAssets).set({ status: "FULLY_DEPRECIATED", updatedAt: new Date() }).where(eq(fixedAssets.id, asset.id));
          continue;
        }
        const amount = round2(Math.min(monthly, remaining));

        // An asset with no GL accounts is register-only and never reaches the ledger
        // (createAssetAction does not capitalise it either), so advancing its schedule
        // alone is correct. A half-linked asset is a broken configuration: it would
        // accrue depreciation on the register with nothing in the GL, and the
        // alreadyPosted guard above would then block ever posting it once the accounts
        // were filled in. Skip it rather than record an unpostable line.
        const linked = !!asset.glDeprecExpenseAccountId && !!asset.glAccumDeprecAccountId;
        if (!linked && (asset.glDeprecExpenseAccountId || asset.glAccumDeprecAccountId)) {
          skipped.push(asset.code);
          continue;
        }

        let jeId: string | null = null;
        if (linked) {
          const periodDate = new Date(year, month - 1, 28);
          jeId = await postEntry(tx, {
            orgId,
            userId,
            sourceType: "DEPRECIATION",
            sourceId: await freshSourceId(tx, orgId, "DEPRECIATION", `${asset.id}:${year}:${month}`),
            date: periodDate,
            description: `إهلاك: ${asset.nameAr} (${year}/${String(month).padStart(2, "0")})`,
            lines: [
              // `linked` above guarantees both are set; the boolean just doesn't narrow.
              { accountId: asset.glDeprecExpenseAccountId!, debit: amount, credit: 0, description: asset.nameAr },
              { accountId: asset.glAccumDeprecAccountId!,   debit: 0, credit: amount, description: asset.nameAr },
            ],
          });
        }

        // Record depreciation line
        await tx.insert(assetDepreciationLines).values({
          organizationId: orgId,
          assetId: asset.id,
          periodYear: year,
          periodMonth: month,
          amount: String(amount),
          journalEntryId: jeId,
        });

        // Update asset accumulated depreciation
        const newAccum = round2(Number(asset.accumulatedDepreciation) + amount);
        const newNBV   = round2(Number(asset.purchaseCost) - newAccum);
        const newStatus = newNBV <= Number(asset.salvageValue) + 0.01 ? "FULLY_DEPRECIATED" : "ACTIVE";

        await tx.update(fixedAssets).set({
          accumulatedDepreciation: String(newAccum),
          netBookValue: String(newNBV),
          status: newStatus,
          updatedAt: new Date(),
        }).where(eq(fixedAssets.id, asset.id));

        posted++;
      }
    });

    revalidatePath("/accounting/assets");
    return { ok: true, count: posted, skipped: skipped.length ? skipped : undefined };
  });
}

/**
 * Gain/loss-on-disposal accounts, created on first use.
 *
 * They are not in the base chart for existing tenants, so mirror the approach
 * ensureAmazonAccounts uses rather than making every org re-bootstrap its chart.
 */
async function ensureDisposalAccounts(orgId: string, tx: Tx): Promise<{ gain: string; loss: string }> {
  // Configured accounts (assetDisposalGain/Loss) win; else create the default codes.
  const ov = await resolveAccountIds(orgId, ["4202", "5303"], tx);
  let gain = ov["4202"];
  let loss = ov["5303"];
  if (!gain || !loss) {
    const parents = await tx.select({ id: accounts.id, code: accounts.code }).from(accounts)
      .where(and(eq(accounts.organizationId, orgId), inArray(accounts.code, ["4", "5"])));
    const byCode = new Map(parents.map((a) => [a.code, a.id]));
    if (!gain) {
      const [r] = await tx.insert(accounts).values({
        organizationId: orgId, code: "4202", nameAr: "أرباح بيع أصول ثابتة", type: "REVENUE", normalBalance: "CREDIT",
        parentId: byCode.get("4") ?? null, isLeaf: true,
      }).returning({ id: accounts.id });
      gain = r.id;
    }
    if (!loss) {
      const [r] = await tx.insert(accounts).values({
        organizationId: orgId, code: "5303", nameAr: "خسائر بيع أصول ثابتة", type: "EXPENSE", normalBalance: "DEBIT",
        parentId: byCode.get("5") ?? null, isLeaf: true,
      }).returning({ id: accounts.id });
      loss = r.id;
    }
  }
  return { gain, loss };
}

/* ── Dispose asset ─────────────────────────────────────────── */
/**
 * Retire an asset and take it off the books.
 *
 *   Dr cash/bank            proceeds
 *   Dr accumulated deprec.  accumulated
 *     Cr asset account        purchase cost
 *     Cr gain on disposal     (or Dr loss) — the balancing figure, proceeds − NBV
 *
 * This used to write the register row and post nothing at all, so a 50,000 asset
 * with 30,000 accumulated depreciation sold for 25,000 left the asset on the
 * balance sheet at 20,000 forever, the 25,000 of cash outside the ledger, and the
 * 5,000 gain out of the income statement.
 *
 * An asset with no GL accounts linked was never capitalised (createAssetAction does
 * not post — see its note), so for those the register update alone is correct and
 * no entry is written.
 */
export async function disposeAssetAction(input: {
  id: string;
  disposalDate: string;
  disposalProceeds?: number;
  /** Cash/bank account that received the proceeds. Required when proceeds > 0. */
  proceedsAccountId?: string;
  notes?: string;
}): Promise<ActionState> {
  const auth = await authorizeErp("accounting.post");
  if ("error" in auth) return auth;
  const { orgId, userId } = auth;
  return withOrgScope(orgId, false, async () => {

    const [asset] = await db
      .select()
      .from(fixedAssets)
      .where(and(eq(fixedAssets.id, input.id), eq(fixedAssets.organizationId, orgId)));
    if (!asset) return { error: "الأصل غير موجود" };
    if (asset.status === "DISPOSED") return { error: "تم التخلّص من هذا الأصل مسبقًا" };

    const disposalDate = new Date(input.disposalDate);
    if (Number.isNaN(disposalDate.getTime())) return { error: "تاريخ الاستبعاد غير صالح" };
    const proceeds = round2(input.disposalProceeds ?? 0);
    if (proceeds < 0) return { error: "متحصّلات البيع غير صالحة" };

    // Post only when the asset is actually on the books. Half-linked is a broken
    // configuration, not a register-only asset: depreciation has been crediting
    // accumulated depreciation, and leaving it there would strand that balance.
    const onBooks = !!asset.glAssetAccountId && !!asset.glAccumDeprecAccountId;
    if (!onBooks && (asset.glAssetAccountId || asset.glAccumDeprecAccountId)) {
      return { error: "حسابات الأصل غير مكتملة (حساب الأصل/الإهلاك المتراكم) — أكملها قبل الاستبعاد" };
    }
    if (onBooks && proceeds > 0 && !input.proceedsAccountId) {
      return { error: "اختر حساب النقدية/البنك الذي استلم متحصّلات البيع" };
    }

    try {
      await db.transaction(async (tx) => {
        if (onBooks) {
          const { gain, loss } = await ensureDisposalAccounts(orgId, tx);
          const lines = buildDisposalLines({
            cost: Number(asset.purchaseCost),
            accumulatedDepreciation: Number(asset.accumulatedDepreciation),
            proceeds,
            assetName: asset.nameAr,
            accounts: {
              asset: asset.glAssetAccountId!,
              accumDeprec: asset.glAccumDeprecAccountId!,
              proceeds: input.proceedsAccountId,
              gain,
              loss,
            },
          });

          await postEntry(tx, {
            orgId,
            userId,
            sourceType: "ASSET_DISPOSAL",
            sourceId: await freshSourceId(tx, orgId, "ASSET_DISPOSAL", asset.id),
            date: disposalDate,
            description: `استبعاد أصل: ${asset.nameAr} (${asset.code})`,
            journalType: "GENERAL",
            lines,
          });
        }

        await tx.update(fixedAssets).set({
          status: "DISPOSED",
          disposalDate,
          disposalProceeds: input.disposalProceeds ? String(proceeds) : null,
          // The asset is gone: its remaining book value leaves with it.
          netBookValue: "0",
          notes: input.notes?.trim() || asset.notes,
          updatedAt: new Date(),
        }).where(eq(fixedAssets.id, input.id));
      });
    } catch (e) {
      return { error: e instanceof Error ? e.message : "تعذّر ترحيل قيد الاستبعاد" };
    }

    revalidatePath("/accounting/assets");
    revalidatePath(`/accounting/assets/${input.id}`);
    revalidatePath("/accounting/journal");
    return { ok: true };
  });
}

/* ── Undo: reverse one month's depreciation ───────────────── */
/**
 * Take back the depreciation posted for one month — the "posted the wrong month / ran it
 * twice by mistake" undo. Only the LATEST month on each asset can go (the schedule is a
 * running total), and never on a disposed asset (undo the disposal first). Each entry is
 * reversed on its own date while the period is open, otherwise today.
 */
export async function reverseDepreciationAction(input: { year: number; month: number }): Promise<ActionState & { count?: number }> {
  const auth = await authorizeErp("accounting.post");
  if ("error" in auth) return auth;
  const { orgId, userId } = auth;
  return withOrgScope(orgId, false, async () => {
    const { year, month } = input;
    const lines = await db.select().from(assetDepreciationLines)
      .where(and(eq(assetDepreciationLines.organizationId, orgId), eq(assetDepreciationLines.periodYear, year), eq(assetDepreciationLines.periodMonth, month)));
    if (!lines.length) return { error: "لا يوجد إهلاك مُرحّل لهذه الفترة" };

    try {
      await db.transaction(async (tx) => {
        for (const ln of lines) {
          const [asset] = await tx.select().from(fixedAssets).where(eq(fixedAssets.id, ln.assetId)).for("update").limit(1);
          if (!asset) continue;
          if (asset.status === "DISPOSED") throw new Error(`الأصل «${asset.nameAr}» مُستبعَد — ألغِ الاستبعاد أولاً`);
          const [later] = await tx.select({ id: assetDepreciationLines.id }).from(assetDepreciationLines)
            .where(and(eq(assetDepreciationLines.assetId, asset.id),
              sql`${assetDepreciationLines.periodYear} * 12 + ${assetDepreciationLines.periodMonth} > ${year * 12 + month}`)).limit(1);
          if (later) throw new Error(`الأصل «${asset.nameAr}» عليه إهلاك لشهر بعد ده — اعكس الشهور الأحدث أولاً`);

          for (const e of await liveEntries(tx, orgId, "DEPRECIATION", `${asset.id}:${year}:${month}`)) {
            const d = await cancellationDate(tx, orgId, e.date);
            await reverseEntry(tx, { orgId, entryId: e.id, date: d, userId, reason: `عكس إهلاك ${year}/${month}` });
          }
          await tx.delete(assetDepreciationLines).where(eq(assetDepreciationLines.id, ln.id));
          const accum = round2(Number(asset.accumulatedDepreciation) - Number(ln.amount));
          await tx.update(fixedAssets).set({
            accumulatedDepreciation: String(accum),
            netBookValue: String(round2(Number(asset.purchaseCost) - accum)),
            status: "ACTIVE",
            updatedAt: new Date(),
          }).where(eq(fixedAssets.id, asset.id));
        }
        await recordAudit(tx, { orgId, userId, action: "REVERSE", entityType: "DEPRECIATION", entityId: `${year}-${month}`, summary: `عكس إهلاك ${year}/${String(month).padStart(2, "0")} (${lines.length} أصل)` });
      });
    } catch (e) {
      return { error: e instanceof Error ? e.message : "تعذّر عكس الإهلاك" };
    }
    revalidatePath("/accounting/assets");
    revalidatePath("/accounting/journal");
    return { ok: true, count: lines.length };
  });
}

/* ── Undo: bring a disposed asset back ────────────────────── */
/** Reverse a disposal entered by mistake: the asset is back on the books as it was. */
export async function undoAssetDisposalAction(id: string): Promise<ActionState> {
  const auth = await authorizeErp("accounting.post");
  if ("error" in auth) return auth;
  const { orgId, userId } = auth;
  return withOrgScope(orgId, false, async () => {
    const [asset] = await db.select().from(fixedAssets).where(and(eq(fixedAssets.id, id), eq(fixedAssets.organizationId, orgId))).limit(1);
    if (!asset) return { error: "الأصل غير موجود" };
    if (asset.status !== "DISPOSED") return { error: "الأصل غير مُستبعَد" };
    try {
      await db.transaction(async (tx) => {
        for (const e of await liveEntries(tx, orgId, "ASSET_DISPOSAL", asset.id)) {
          const d = await cancellationDate(tx, orgId, e.date);
          await reverseEntry(tx, { orgId, entryId: e.id, date: d, userId, reason: `إلغاء استبعاد ${asset.code}` });
        }
        const nbv = round2(Number(asset.purchaseCost) - Number(asset.accumulatedDepreciation));
        await tx.update(fixedAssets).set({
          status: nbv <= Number(asset.salvageValue) + 0.01 ? "FULLY_DEPRECIATED" : "ACTIVE",
          disposalDate: null, disposalProceeds: null, netBookValue: String(nbv), updatedAt: new Date(),
        }).where(eq(fixedAssets.id, asset.id));
        await recordAudit(tx, { orgId, userId, action: "REVERSE", entityType: "FIXED_ASSET", entityId: asset.id, entityNumber: asset.code, summary: `إلغاء استبعاد الأصل ${asset.code} وعكس قيده` });
      });
    } catch (e) {
      return { error: e instanceof Error ? e.message : "تعذّر إلغاء الاستبعاد" };
    }
    revalidatePath("/accounting/assets");
    revalidatePath(`/accounting/assets/${id}`);
    revalidatePath("/accounting/journal");
    return { ok: true };
  });
}

/* ── Cancel an asset registered by mistake ────────────────── */
/** Only before any depreciation: reverses the acquisition entry and keeps the asset as CANCELLED. */
export async function cancelAssetAction(id: string): Promise<ActionState> {
  const auth = await authorizeErp("accounting.post");
  if ("error" in auth) return auth;
  const { orgId, userId } = auth;
  return withOrgScope(orgId, false, async () => {
    const [asset] = await db.select().from(fixedAssets).where(and(eq(fixedAssets.id, id), eq(fixedAssets.organizationId, orgId))).limit(1);
    if (!asset) return { error: "الأصل غير موجود" };
    if (asset.status === "CANCELLED") return { error: "الأصل ملغي بالفعل" };
    if (asset.status === "DISPOSED") return { error: "الأصل مُستبعَد — ألغِ الاستبعاد أولاً" };
    const [dep] = await db.select({ id: assetDepreciationLines.id }).from(assetDepreciationLines).where(eq(assetDepreciationLines.assetId, id)).limit(1);
    if (dep) return { error: "الأصل عليه إهلاك مُرحّل — اعكس الإهلاك أولاً" };
    try {
      await db.transaction(async (tx) => {
        for (const e of await liveEntries(tx, orgId, "ASSET_ACQUISITION", asset.id)) {
          const d = await cancellationDate(tx, orgId, e.date);
          await reverseEntry(tx, { orgId, entryId: e.id, date: d, userId, reason: `إلغاء الأصل ${asset.code}` });
        }
        await tx.update(fixedAssets).set({ status: "CANCELLED", netBookValue: "0", updatedAt: new Date() }).where(eq(fixedAssets.id, asset.id));
        await recordAudit(tx, { orgId, userId, action: "CANCEL", entityType: "FIXED_ASSET", entityId: asset.id, entityNumber: asset.code, summary: `إلغاء الأصل ${asset.code}` });
      });
    } catch (e) {
      return { error: e instanceof Error ? e.message : "تعذّر إلغاء الأصل" };
    }
    revalidatePath("/accounting/assets");
    revalidatePath(`/accounting/assets/${id}`);
    revalidatePath("/accounting/journal");
    return { ok: true };
  });
}
