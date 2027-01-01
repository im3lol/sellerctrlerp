import "server-only";
import { and, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { backoffUntil, BACKOFF_LOOKBACK } from "./backoff";
import { db } from "@/lib/db";
import { platformCredentials, syncRuns } from "@/db/schema";
import { withPlatformScope } from "@/lib/db-scope";
import { enqueue, QUEUES } from "./queues";
import { incrementalFrom } from "@/lib/erp/marketplace/sync-core";
import { getConnector } from "@/lib/erp/marketplace/registry";
import { orgMaySync } from "./org-gate";

const DAY_MS = 24 * 60 * 60 * 1000;
// A RUNNING order/settlement sync older than this is treated as dead. Generous on
// purpose: the SP-API item pull is paced ~2s/order, so a few hundred orders is a
// legitimately >15-min run — reaping it early let the scheduler stack a SECOND
// concurrent sync for the same org (quota burn + duplicate work).
const STALE_MIN = 60;
const SETTLE_MS = 12 * 60 * 60 * 1000; // settlements settle ~biweekly → a slow (12h) check is plenty
const RETURNS_MS = 12 * 60 * 60 * 1000; // FBA returns report — twice a day is plenty
const FINANCE_MS = 24 * 60 * 60 * 1000; // reimbursements + ledger — daily
const FEES_MS = 7 * 24 * 60 * 60 * 1000; // fee estimates — weekly (also on-demand button)
const AUDIT_MS = 24 * 60 * 60 * 1000; // FBA inventory audit — daily, so the shipment plan reads fresh numbers

/**
 * Enqueue the due sync jobs for every autoSync connection: an incremental
 * `amazon-orders` job every run (near-real-time order pickup) + a daily
 * `amazon-discovery` job when the product catalog is stale. Enqueue-only — the
 * worker does the SP-API work. Shared by the cron route and the worker timer.
 */
export async function enqueueDueSyncs(now = Date.now()): Promise<{ orders: number; discovery: number; settlements: number; feeds: number; total: number }> {
  return withPlatformScope(async () => {
    // Reap dead RUNNING order/settlement syncs (a crashed job never wrote its finish
    // row) so the dedup checks below don't block forever on a stuck run.
    await db.update(syncRuns).set({ status: "FAILED", finishedAt: new Date(), error: "توقّف غير متوقّع" })
      // DISCOVERY/IMPORT/INVENTORY were missing, so a product sync that died stayed
      // RUNNING for good — seven Noon discovery runs had sat there for up to 14 days.
      .where(and(inArray(syncRuns.kind, ["ORDERS", "SETTLEMENTS", "RETURNS", "REMOVALS", "REIMBURSEMENTS", "LEDGER", "PRICING", "DISCOVERY", "IMPORT", "INVENTORY"]), eq(syncRuns.status, "RUNNING"),
        sql`${syncRuns.startedAt} < now() - interval '${sql.raw(String(STALE_MIN))} minutes'`));

    const creds = await db.select({
      orgId: platformCredentials.organizationId,
      provider: platformCredentials.provider,
      marketplaceId: platformCredentials.marketplaceId,
      productsSyncedAt: platformCredentials.productsSyncedAt,
      ordersSyncedAt: platformCredentials.ordersSyncedAt,
      settlementsSyncedAt: platformCredentials.settlementsSyncedAt,
      returnsSyncedAt: platformCredentials.returnsSyncedAt,
      removalsSyncedAt: platformCredentials.removalsSyncedAt,
      reimbursementsSyncedAt: platformCredentials.reimbursementsSyncedAt,
      ledgerSyncedAt: platformCredentials.ledgerSyncedAt,
      feesSyncedAt: platformCredentials.feesSyncedAt,
      connectedAt: platformCredentials.connectedAt,
    }).from(platformCredentials)
      // needsReauth: the token is revoked — scheduling more jobs just burns LWA
      // calls and fills sync_runs with the same failure until the org reconnects.
      .where(and(eq(platformCredentials.autoSync, true), eq(platformCredentials.needsReauth, false)));

    // Is a RUNNING sync of `kind` already in flight for this org (within the stale window)?
    const isRunning = async (orgId: string, kind: string) => {
      const [r] = await db.select({ id: syncRuns.id }).from(syncRuns)
        .where(and(eq(syncRuns.organizationId, orgId), eq(syncRuns.kind, kind), eq(syncRuns.status, "RUNNING"),
          gt(syncRuns.startedAt, new Date(now - STALE_MIN * 60 * 1000)))).limit(1);
      return !!r;
    };

    // A sync that keeps failing never advances its watermark, so it stays "due" and was
    // re-enqueued every tick — Noon discovery ran 266 times a day, two-thirds failing.
    // Back off 1 → 5 → 30 → 120 minutes per consecutive failure; one success resets it.
    const backedOff = async (orgId: string, provider: string, kind: string) => {
      const recent = await db.select({ status: syncRuns.status, startedAt: syncRuns.startedAt }).from(syncRuns)
        .where(and(eq(syncRuns.organizationId, orgId), eq(syncRuns.provider, provider), eq(syncRuns.kind, kind)))
        .orderBy(desc(syncRuns.startedAt)).limit(BACKOFF_LOOKBACK);
      const until = backoffUntil(recent);
      return !!until && until.getTime() > now;
    };

    // When a kind last started for this connection — for the daily feeds that keep no watermark.
    const lastRunAt = async (orgId: string, provider: string, kind: string) => {
      const [r] = await db.select({ at: syncRuns.startedAt }).from(syncRuns)
        .where(and(eq(syncRuns.organizationId, orgId), eq(syncRuns.provider, provider), eq(syncRuns.kind, kind)))
        .orderBy(desc(syncRuns.startedAt)).limit(1);
      return r?.at ?? null;
    };

    let orders = 0, discovery = 0, settlements = 0, feeds = 0;
    // A suspended / expired company, or one whose plan has no marketplace module, is not synced at all.
    // Its watermarks stay where they are, so a reactivated company picks up from there.
    const allowed = new Map<string, boolean>();
    for (const c of creds) {
      if (!allowed.has(c.orgId)) allowed.set(c.orgId, await orgMaySync(c.orgId).catch(() => false));
      if (!allowed.get(c.orgId)) continue;
      const connectedAt = c.connectedAt ? new Date(c.connectedAt) : null;
      // The finance feeds below are Amazon-shaped. A connector that doesn't implement a
      // feed (Woo/Jumia/Noon have no settlements/returns/reimbursements/…) must NOT be
      // enqueued for it — the *Core would just early-return and fill sync_runs with noise.
      const conn = getConnector(c.provider);
      const can = {
        settlements: !!conn?.fetchSettlements,
        returns: !!conn?.fetchReturns,
        removals: !!conn?.fetchRemovals,
        reimbursements: !!conn?.fetchReimbursements,
        ledger: !!conn?.fetchLedgerEvents,
        fees: !!conn?.fetchFees,
      };
      // Don't stack order jobs: skip if one is already running for this org (else a
      // slow/rate-limited sync piles up dozens of concurrent jobs that jam Amazon).
      if (!(await isRunning(c.orgId, "ORDERS")) && !(await backedOff(c.orgId, c.provider, "ORDERS"))) {
        const oSince = incrementalFrom(c.ordersSyncedAt ? new Date(c.ordersSyncedAt) : null, connectedAt, now).toISOString();
        if (await enqueue(QUEUES.orders, { orgId: c.orgId, provider: c.provider, marketplaceId: c.marketplaceId ?? undefined, since: oSince })) orders++;
      }

      const stale = !c.productsSyncedAt || now - new Date(c.productsSyncedAt).getTime() > 20 * (DAY_MS / 24);
      // Discovery had neither guard the other kinds have: no "already running" check and
      // no pause after a failure.
      if (stale && !(await isRunning(c.orgId, "DISCOVERY")) && !(await backedOff(c.orgId, c.provider, "DISCOVERY"))) {
        const pSince = c.productsSyncedAt ? incrementalFrom(new Date(c.productsSyncedAt), connectedAt, now).toISOString() : undefined;
        if (await enqueue(QUEUES.discovery, { orgId: c.orgId, provider: c.provider, marketplaceId: c.marketplaceId ?? undefined, since: pSince })) discovery++;
      }

      // Settlements: slow cadence (~biweekly settlement periods), same dedup as orders.
      const settleDue = can.settlements && (!c.settlementsSyncedAt || now - new Date(c.settlementsSyncedAt).getTime() > SETTLE_MS);
      if (settleDue && !(await isRunning(c.orgId, "SETTLEMENTS"))) {
        const sSince = c.settlementsSyncedAt ? incrementalFrom(new Date(c.settlementsSyncedAt), connectedAt, now).toISOString() : undefined;
        if (await enqueue(QUEUES.settlements, { orgId: c.orgId, provider: c.provider, marketplaceId: c.marketplaceId ?? undefined, since: sSince })) settlements++;
      }

      // Report-driven feeds: cadence timers with the same RUNNING dedup. Each
      // handler advances its watermark up-front (reports-quota back-off).
      const base = { orgId: c.orgId, provider: c.provider, marketplaceId: c.marketplaceId ?? undefined };
      const due = (at: Date | null, ms: number) => !at || now - new Date(at).getTime() > ms;
      if (can.returns && due(c.returnsSyncedAt, RETURNS_MS) && !(await isRunning(c.orgId, "RETURNS"))) {
        if (await enqueue(QUEUES.returns, base)) feeds++;
      }
      if (can.removals && due(c.removalsSyncedAt, RETURNS_MS) && !(await isRunning(c.orgId, "REMOVALS"))) {
        if (await enqueue(QUEUES.removals, base)) feeds++;
      }
      if (can.reimbursements && due(c.reimbursementsSyncedAt, FINANCE_MS) && !(await isRunning(c.orgId, "REIMBURSEMENTS"))) {
        if (await enqueue(QUEUES.reimbursements, base)) feeds++;
      }
      if (can.ledger && due(c.ledgerSyncedAt, FINANCE_MS) && !(await isRunning(c.orgId, "LEDGER"))) {
        if (await enqueue(QUEUES.ledger, base)) feeds++;
      }
      if (can.fees && due(c.feesSyncedAt, FEES_MS) && !(await isRunning(c.orgId, "PRICING"))) {
        if (await enqueue(QUEUES.pricing, base)) feeds++;
      }
      // FBA audit: kept fresh daily for an org that has run one — the first run stays a
      // deliberate click (it needs the platform's warehouse set). Read-only either way.
      if (conn?.fetchInventoryDetail && !(await isRunning(c.orgId, "INVENTORY")) && !(await backedOff(c.orgId, c.provider, "INVENTORY"))) {
        const last = await lastRunAt(c.orgId, c.provider, "INVENTORY");
        if (last && due(last, AUDIT_MS) && (await enqueue(QUEUES.inventory, base))) feeds++;
      }
    }
    return { orders, discovery, settlements, feeds, total: creds.length };
  });
}

let timer: NodeJS.Timeout | null = null;

/**
 * Run enqueueDueSyncs on a timer inside the worker — near-real-time order pickup
 * with NO external scheduler (works on local Docker and any host). Idempotent.
 * ponytail: consecutive ticks may re-enqueue the same window before the prior job
 * bumps the watermark; runOrdersJob is idempotent (dup orders skipped), so harmless.
 */
export function startScheduler(intervalMs = 60_000): void {
  if (timer) return;
  const tick = () => {
    void enqueueDueSyncs().catch((e) => console.error("[scheduler] enqueue failed:", e));
    void import("@/lib/erp/cloud-backup-jobs").then(m=>m.scheduleCloudBackups()).catch(()=>console.error("[scheduler] cloud backup scheduling failed"));
  };
  timer = setInterval(tick, intervalMs);
  void tick(); // fire once on boot
  console.log(`[scheduler] auto-sync every ${Math.round(intervalMs / 1000)}s`);
}
