import { and, eq, gt, gte, inArray, lt, lte, or } from "drizzle-orm";
import { db } from "@/lib/db";
import { organizations, organizationMembers, users, platformCredentials, orgSubscriptions, syncRuns, salesInvoices, customers } from "@/db/schema";
import { parseReminderPolicy, reminderDue } from "@/lib/erp/reminders";
import { docLinkUrl } from "@/lib/erp/doc-link";
import { getMemberAccess } from "@/lib/erp/auth-guard";
import { listStuckDocs } from "@/lib/erp/stuck-docs";
import { expiryReminderEmail } from "@/lib/saas/email-templates";
import { computeNotifications } from "@/lib/erp/notifications-data";
import { generateDueRecurringExpenses, generateDueRecurringJournals, generateDueRecurringSalesInvoices } from "@/lib/erp/recurring";
import { incrementalFrom } from "@/lib/erp/marketplace/sync-core";
import { enqueue, QUEUES } from "@/lib/queue/queues";
import { redisEnabled } from "@/lib/queue/redis";
import { sendEmail } from "@/lib/erp/email";
import { withPlatformScope } from "@/lib/db-scope";
import { secretEquals } from "@/lib/crypto";
import { log } from "@/lib/log";
import { writeDailySnapshot, sweepExpirations } from "@/lib/erp/platform-metrics";
import { runDailyBackup } from "@/lib/erp/backup-maintenance";
import { pruneReportDownloads } from "@/lib/erp/report-downloads-core";
import { getControlDivergences } from "@/lib/erp/control-reconciliation";
import { purgeDueOrganizations } from "@/lib/erp/org-deletion";
import { localeForEmail } from "@/lib/saas/email";
import { DEFAULT_LOCALE, dirOf, fill, isLocale, translator, type Locale } from "@/lib/i18n";
import { recordCronRun } from "@/lib/system-health";
import { remindAmazonKeyRotation } from "@/lib/saas/amazon-key-alerts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const fmt = (n: number, locale: Locale) => n.toLocaleString(locale === "en" ? "en-US" : "ar-EG-u-nu-latn");
// The count sits at the far end of the row: left in Arabic, right in English.
const row = (label: string, count: number, href: string, locale: Locale) =>
  `<tr style="border-bottom:1px solid #eee"><td style="padding:10px 0"><a href="${href}" style="color:#1e3a8a;text-decoration:none">${label}</a></td><td style="padding:10px 0;text-align:${locale === "en" ? "right" : "left"};font-weight:bold">${fmt(count, locale)}</td></tr>`;

/**
 * Daily jobs (driven by the compose cron sidecar, guarded by CRON_SECRET), ending with a
 * reminder digest emailed to each active member — only what their permissions show.
 * The digest is a no-op when email isn't configured (sendEmail returns false).
 */
export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  const provided = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  if (!secret || !secretEquals(provided, secret)) {
    return new Response("Unauthorized", { status: 401 });
  }

  const origin = process.env.APP_URL || new URL(req.url).origin;
  // Cross-org daily job (no active tenant) — platform scope so per-org reads/writes
  // for every organization bypass RLS.
  await recordCronRun("started");
  return withPlatformScope(async () => {
  // 0) Delete companies past their deletion grace period + expired demo companies — first,
  //    so nothing below spends a backup or an email on them.
  let purged = 0;
  try { purged = await purgeDueOrganizations(); } catch (e) { log.error("cron.org_purge_failed", { err: e }); }
  // Demo companies get no recurring docs, backups or digests.
  const orgs = await db.select({ id: organizations.id, name: organizations.nameAr }).from(organizations).where(eq(organizations.isSandbox, false));
  const now = new Date();

  // 1) Materialise due recurring expenses + journals as DRAFTs (regardless of email config).
  let generated = 0;
  for (const org of orgs) {
    try { generated += await generateDueRecurringExpenses(org.id, now); } catch (e) { log.warn("cron.recurring_expenses_failed", { orgId: org.id, err: e }); }
    try { generated += await generateDueRecurringJournals(org.id, now); } catch (e) { log.warn("cron.recurring_journals_failed", { orgId: org.id, err: e }); }
    try { generated += await generateDueRecurringSalesInvoices(org.id, now); } catch (e) { log.warn("cron.recurring_sales_failed", { orgId: org.id, err: e }); }
  }

  // 1b) Daily marketplace discovery — ENQUEUE one incremental discovery job per
  // auto-sync connection (the BullMQ worker does the actual SP-API pull, so this
  // stays light and never starves DB connections). Replaces the old per-minute
  // cron + inline heavy sync. No Redis → skipped (queue unavailable).
  let productsRun = 0;
  const conns = await db.select({ orgId: platformCredentials.organizationId, provider: platformCredentials.provider, productsSyncedAt: platformCredentials.productsSyncedAt, connectedAt: platformCredentials.connectedAt })
    .from(platformCredentials).where(eq(platformCredentials.autoSync, true));
  for (const c of conns) {
    try {
      const since = c.productsSyncedAt
        ? incrementalFrom(new Date(c.productsSyncedAt), c.connectedAt ? new Date(c.connectedAt) : null, now.getTime()).toISOString()
        : undefined;
      if (await enqueue(QUEUES.discovery, { orgId: c.orgId, provider: c.provider, since })) productsRun++;
    } catch (e) { log.warn("cron.discovery_enqueue_failed", { orgId: c.orgId, provider: c.provider, err: e }); }
  }

  // 1c) Platform SaaS metrics: mark any lapsed subscriptions as EXPIRED events, then
  // snapshot today's MRR — the only source of trend/churn history.
  let expired = 0;
  try { expired = await sweepExpirations(now); } catch (e) { log.warn("cron.sweep_expirations_failed", { err: e }); }
  try { await writeDailySnapshot(now); } catch (e) { log.warn("cron.mrr_snapshot_failed", { err: e }); }
  try { await pruneReportDownloads(7); } catch (e) { log.warn("cron.prune_reports_failed", { err: e }); }

  // 1e) Subscription expiry reminders (dunning) WITH missed-run catch-up. Each threshold
  // (7 / 3 / 1 days) fires exactly once per cycle via the per-org `dunning_stage` marker,
  // so a skipped 06:00 run (laptop asleep) still fires the threshold on the next run
  // instead of losing it — no more silent churn. Current bucket = smallest threshold that
  // is ≥ daysLeft (5→7, 2→3, 1→1); we send when it's nearer than the last sent.
  let reminders = 0;
  try {
    const soon = new Date(now.getTime() + 8 * 86400000);
    const expiring = await db.select({
      orgId: orgSubscriptions.organizationId, stage: orgSubscriptions.dunningStage,
      email: organizations.email, name: organizations.nameAr,
      planName: orgSubscriptions.planName, expiresAt: orgSubscriptions.expiresAt,
    }).from(orgSubscriptions)
      .innerJoin(organizations, eq(organizations.id, orgSubscriptions.organizationId))
      .where(and(eq(orgSubscriptions.status, "ACTIVE"), gte(orgSubscriptions.expiresAt, now), lte(orgSubscriptions.expiresAt, soon)));
    for (const s of expiring) {
      if (!s.expiresAt) continue;
      const daysLeft = Math.ceil((new Date(s.expiresAt).getTime() - now.getTime()) / 86400000);
      const bucket = [7, 3, 1].filter((t) => daysLeft <= t).sort((a, b) => a - b)[0];
      if (bucket == null) continue;             // >7 days out — not in the dunning window yet
      if ((s.stage ?? 999) <= bucket) continue; // this bucket (or a nearer one) already sent
      if (s.email) {
        const mail = expiryReminderEmail({ orgName: s.name, planName: s.planName ?? "", daysLeft, expiresAt: new Date(s.expiresAt), appUrl: origin }, await localeForEmail(s.email));
        if (await sendEmail({ to: s.email, subject: mail.subject, html: mail.html, text: mail.text })) reminders++;
      }
      // Mark the threshold consumed (even if email is unconfigured/failed) so it doesn't reprocess daily.
      await db.update(orgSubscriptions).set({ dunningStage: bucket }).where(eq(orgSubscriptions.organizationId, s.orgId));
    }
    // Reset the marker once an org renews out of the window, so the next cycle re-duns.
    await db.update(orgSubscriptions).set({ dunningStage: 999 })
      .where(and(eq(orgSubscriptions.status, "ACTIVE"), gte(orgSubscriptions.expiresAt, soon)));
  } catch (e) { log.error("cron.expiry_reminders_failed", { err: e }); }

  // 1e2) Telegram reminder before the Amazon app key's 180-day rotation deadline.
  try { await remindAmazonKeyRotation(now); } catch (e) { log.warn("cron.amazon_key_reminder_failed", { err: e }); }

  // 1f) Overdue-invoice reminders (lib/erp/reminders.ts): for each company that switched them
  // on, one email per stage to the customer, carrying the invoice's customer link. The stage
  // is marked even when the email can't go out (no address, mailbox not set up), so nothing
  // retries daily — and a missed run sends only the latest stage, never a burst.
  try {
    const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c);
    const companies = await db.select({ id: organizations.id, name: organizations.nameAr, phone: organizations.phone, email: organizations.email, policy: organizations.approvalPolicy }).from(organizations);
    for (const o of companies) {
      const policy = parseReminderPolicy(o.policy);
      if (!policy.enabled) continue;
      // The company writes to its customers in the language its owner works in.
      const loc = await localeForEmail(o.email);
      const t = translator(loc);
      const overdue = await db.select({
        id: salesInvoices.id, number: salesInvoices.number, dueDate: salesInvoices.dueDate, balance: salesInvoices.balanceDue,
        currency: salesInvoices.currencyCode, stage: salesInvoices.reminderStage, email: customers.email, customer: customers.nameAr,
      }).from(salesInvoices).innerJoin(customers, eq(customers.id, salesInvoices.customerId))
        .where(and(eq(salesInvoices.organizationId, o.id), inArray(salesInvoices.status, ["POSTED", "PARTIAL_PAID"]),
          gt(salesInvoices.balanceDue, "0"), lt(salesInvoices.dueDate, now)));
      for (const inv of overdue) {
        if (!inv.dueDate) continue;
        const days = Math.floor((now.getTime() - new Date(inv.dueDate).getTime()) / 86400000);
        const stage = reminderDue(days, policy.stages, inv.stage);
        if (stage == null) continue;
        if (inv.email) {
          const link = docLinkUrl(origin, { o: o.id, k: "SI", id: inv.id });
          const amount = Number(inv.balance).toLocaleString(loc === "en" ? "en-US" : "ar-EG-u-nu-latn", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
          const html = `<div dir="${dirOf(loc)}" style="font-family:sans-serif;max-width:520px;margin:auto">
            <h2 style="color:#1e3a8a">${esc(o.name)}</h2>
            <p>${fill(t("أهلاً {0}،"), [esc(inv.customer)])}</p>
            <p>${fill(t("ده تذكير ودّي إن فاتورة رقم {0} عدّى على ميعاد استحقاقها {1} يوم، والمتبقّي عليها {2}."), [`<b>${esc(inv.number)}</b>`, days, `<b>${amount} ${esc(inv.currency)}</b>`])}</p>
            <p style="margin-top:16px"><a href="${link}" style="background:#1e3a8a;color:#fff;padding:8px 16px;border-radius:8px;text-decoration:none">${t("عرض الفاتورة")}</a></p>
            <p style="color:#777;font-size:12px">${t("لو دفعت خلاص، تجاهل الرسالة دي.")}${o.phone ? fill(t(" لأي استفسار: {0}"), [esc(o.phone)]) : ""}</p>
          </div>`;
          await sendEmail({ to: inv.email, subject: fill(t("تذكير: فاتورة {0} متأخرة"), [inv.number]), html });
        }
        await db.update(salesInvoices).set({ reminderStage: stage }).where(eq(salesInvoices.id, inv.id));
      }
    }
  } catch (e) { log.error("cron.invoice_reminders_failed", { err: e }); }

  // 1d) Per-tenant safety backup to object storage, then prune to the last 14.
  // Fan out one job per tenant when Redis is available so the heavy full-DB export runs
  // concurrently in the worker instead of this 60s function looping serially over the
  // whole fleet (which timed out mid-loop at scale, silently skipping later tenants).
  // No Redis → fall back to the in-line loop (unchanged behavior).
  let backedUp = 0, backupQueued = 0, backupFailed = 0;
  if (redisEnabled()) {
    for (const org of orgs) {
      if (await enqueue(QUEUES.maintenance, { orgId: org.id, provider: "" })) backupQueued++;
    }
  } else {
    for (const org of orgs) {
      try { await runDailyBackup(org.id); backedUp++; } catch { backupFailed++; }
    }
  }

  // 1e) sync_runs gets a row a minute per connected platform (~1,500 a day for one
  // tenant) and nothing ever trimmed it. Keep successes a month and failures a quarter:
  // long enough to investigate, short enough not to grow without bound.
  try {
    const day = 24 * 60 * 60 * 1000;
    await db.delete(syncRuns).where(or(
      and(eq(syncRuns.status, "OK"), lt(syncRuns.startedAt, new Date(now.getTime() - 30 * day))),
      and(eq(syncRuns.status, "FAILED"), lt(syncRuns.startedAt, new Date(now.getTime() - 90 * day))),
    ));
  } catch (e) { log.warn("cron.sync_runs_prune_failed", { err: e }); }

  // 1f) Control-account reconciliation: alert (once, aggregated → Telegram via log.error)
  // if any org's AR/AP control account (GL 1103/2101) diverged from its customer/supplier
  // subledger — the signature of a manual JV that moved the balance sheet without the
  // aging. Only flag when the GL side is material (skips orgs that never posted to the
  // control account — incomplete setup, not a broken tie).
  try {
    const diverged: string[] = [];
    for (const org of orgs) {
      for (const x of await getControlDivergences(org.id)) {
        if (Math.abs(x.gl) > 1) diverged.push(`${org.name}: ${x.label} — دفتر ${x.gl} ≠ فرعي ${x.subledger} (فرق ${x.diff})`);
      }
    }
    if (diverged.length) log.error("cron.control_divergence", { count: diverged.length, details: diverged.slice(0, 20) });
  } catch (e) { log.warn("cron.control_reconciliation_failed", { err: e }); }

  // 2) Daily reminder digest — one email per active member, built from what THEY may see
  //    (a storekeeper gets stock alerts, not overdue invoices). Sequential on purpose: this
  //    runs inside one platform-scope transaction.
  let sent = 0;
  for (const org of orgs) {
    const members = await db.select({ userId: users.id, email: users.email, locale: users.locale })
      .from(organizationMembers).innerJoin(users, eq(users.id, organizationMembers.userId))
      .where(and(eq(organizationMembers.organizationId, org.id), eq(organizationMembers.isActive, true)));
    for (const m of members) {
      try {
        const { permissions } = await getMemberAccess(org.id, { id: m.userId, role: "employee" } as Parameters<typeof getMemberAccess>[1]);
        const n = await computeNotifications(org.id, undefined, permissions, m.userId);
        const stuck = await listStuckDocs(org.id, (p) => permissions.has(p));
        // Written in the member's own language.
        const loc: Locale = isLocale(m.locale) ? m.locale : DEFAULT_LOCALE;
        const t = translator(loc);
        const item = (label: string, count: number, path: string) => row(t(label), count, `${origin}${path}`, loc);
        const lines: string[] = [];
        if (n.pendingApprovals) lines.push(item("✋ مستندات مستنية موافقتك", n.pendingApprovals, "/approvals"));
        if (n.myFollowUps) lines.push(item("📌 متابعات عليك النهارده", n.myFollowUps, "/approvals?tab=tasks"));
        if (stuck.length) lines.push(item("⏳ مستندات واقفة محدش حرّكها", stuck.length, "/approvals?tab=late"));
        if (n.overdueAR) lines.push(row(fill(t("⏰ فواتير بيع متأخرة ({0})"), [fmt(n.overdueTotal, loc)]), n.overdueAR, `${origin}/accounting/aging`, loc));
        if (n.overdueAP) lines.push(row(fill(t("⏰ فواتير شراء متأخرة ({0})"), [fmt(n.overdueAPTotal, loc)]), n.overdueAP, `${origin}/accounting/aging`, loc));
        if (n.lowStock) lines.push(item("📦 أصناف تحت حد الطلب", n.lowStock, "/inventory/reorder"));
        if (n.expiring) lines.push(item("📅 أصناف قرب/بعد انتهاء الصلاحية", n.expiring, "/inventory/expiry"));
        if (lines.length === 0) continue;

        const subject = fill(t("تذكير SellerCtrl — {0}"), [org.name]);
        const html = `<div dir="${dirOf(loc)}" style="font-family:sans-serif;max-width:520px;margin:auto">
          <h2 style="color:#1e3a8a">${subject}</h2>
          <p style="color:#555">${t("لديك مهام تحتاج مراجعة اليوم:")}</p>
          <table style="width:100%;border-collapse:collapse">${lines.join("")}</table>
          <p style="margin-top:16px"><a href="${origin}/approvals" style="background:#1e3a8a;color:#fff;padding:8px 16px;border-radius:8px;text-decoration:none">${t("فتح النظام")}</a></p>
        </div>`;
        if (await sendEmail({ to: m.email, subject, html })) sent++;
      } catch (e) { log.warn("cron.digest_failed", { orgId: org.id, err: e }); }
    }
  }

  const summary = { ok: true, orgs: orgs.length, purged, generated, productsRun, expired, backedUp, backupQueued, backupFailed, reminders, sent };
  await recordCronRun("finished", summary);
  return Response.json(summary);
  });
}
