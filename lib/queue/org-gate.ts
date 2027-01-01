import "server-only";
import { getSubscriptionState } from "@/lib/erp/subscription";

/**
 * Background work runs only for a company that may use it. The scheduler and the worker
 * never passed through authorizeErp, so a SUSPENDED or EXPIRED company kept pulling its
 * marketplace orders (and calling Amazon) — only the odd step that did check the plan
 * failed, which left the orders watermark stuck and the sync retrying every few minutes.
 */

/** Marketplace syncs: a live subscription that includes the marketplace module. */
export async function orgMaySync(orgId: string): Promise<boolean> {
  const s = await getSubscriptionState(orgId);
  return s.live && s.modules.includes("marketplace");
}

/** Anything else a company's own work triggers (automation rules): a live subscription. */
export async function orgIsLive(orgId: string): Promise<boolean> {
  return (await getSubscriptionState(orgId)).live;
}
