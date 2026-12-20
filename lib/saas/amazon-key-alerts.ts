import "server-only";
import { eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { platformIntegrations } from "@/db/schema";
import { getTelegramConfig } from "@/lib/saas/telegram";
import { tg } from "@/lib/erp/telegram";
import { log } from "@/lib/log";

// Telegram alerts to the platform owner about the Amazon app key (LWA client secret):
// one when Amazon rejects it, and reminders before Amazon's 180-day rotation deadline.
// Both go to the alert chat set in /admin/integrations → Telegram.

/** Amazon requires a new client secret every 180 days. */
export const AMAZON_SECRET_DAYS = 180;
/** Days-left thresholds that each send one reminder; 0 = the deadline has passed. */
const STAGES = [30, 7, 0] as const;
const REJECT_QUIET_MS = 6 * 3600_000;
const REJECT_KEY = "alert:amazon-key-rejected";

async function notifyOwner(text: string): Promise<boolean> {
  const { alertChatId } = await getTelegramConfig();
  if (!alertChatId) return false;
  const r = await tg("sendMessage", { chat_id: alertChatId, text, disable_web_page_preview: true });
  return !!r?.ok;
}

let lastRejectAlert = 0;
/** True once per quiet window across web + worker (Redis), else per process. */
async function rejectAlertDue(): Promise<boolean> {
  if (Date.now() - lastRejectAlert < REJECT_QUIET_MS) return false;
  lastRejectAlert = Date.now();
  try {
    const { fastRedisReady } = await import("@/lib/queue/redis");
    const r = await fastRedisReady();
    if (r) return (await r.set(REJECT_KEY, "1", "PX", REJECT_QUIET_MS, "NX")) === "OK";
  } catch { /* no Redis: the in-process window above still limits it */ }
  return true;
}

/** Amazon answered invalid_client: the saved app key is wrong or expired, so every
 *  company's Amazon sync is stopped. Never throws. */
export async function reportAmazonKeyRejected(): Promise<void> {
  try {
    log.warn("amazon.app_key_rejected");
    if (!(await rejectAlertDue())) return;
    const origin = process.env.APP_URL || "";
    // Owner-only alert, Arabic like the rest of the platform owner's Telegram messages.
    await notifyOwner(`⛔ أمازون رفضت مفتاح التطبيق (Client Secret)
مزامنة أمازون واقفة لكل الشركات لحد ما المفتاح يتصلّح.

الحل: انسخ الـ Client Secret الحالي من تطبيقك في أمازون، واحفظه في:
${origin}/admin/integrations ← Amazon

التنبيه ده بيتكرر كل 6 ساعات لحد ما يتصلّح.`);
  } catch { /* alerting must never break a sync */ }
}

/** Pure: the reminder stage due now, or null. `sent` = the nearest stage already sent. */
export function keyReminderDue(daysLeft: number, sent: number | null): number | null {
  const due = [...STAGES].filter((s) => daysLeft <= s).sort((a, b) => a - b)[0];
  if (due == null) return null;
  return sent != null && sent <= due ? null : due;
}

/** Daily: remind the owner before the Amazon app key reaches its 180-day deadline. */
export async function remindAmazonKeyRotation(now = new Date()): Promise<void> {
  const [row] = await db.select({ secret: platformIntegrations.clientSecret, extra: platformIntegrations.extra, updatedAt: platformIntegrations.updatedAt })
    .from(platformIntegrations).where(eq(platformIntegrations.code, "AMAZON")).limit(1);
  if (!row?.secret) return; // key only in env: no save date to count from
  const setAt = new Date(typeof row.extra?.secretSetAt === "string" ? row.extra.secretSetAt : row.updatedAt);
  const deadline = new Date(setAt.getTime() + AMAZON_SECRET_DAYS * 86400_000);
  const daysLeft = Math.ceil((deadline.getTime() - now.getTime()) / 86400_000);
  const sent = typeof row.extra?.keyReminderStage === "number" ? row.extra.keyReminderStage : null;
  const stage = keyReminderDue(daysLeft, sent);
  if (stage == null) return;
  const date = deadline.toISOString().slice(0, 10);
  const text = stage === 0
    ? `⛔ مفتاح تطبيق أمازون (Client Secret) عدّى عليه 180 يوم (${date}).\nلو أمازون وقفته، المزامنة هتقف. جدّده من تطبيقك في أمازون واحفظه في /admin/integrations ← Amazon.`
    : `⏰ مفتاح تطبيق أمازون (Client Secret) لازم يتجدد خلال ${daysLeft} يوم (حوالي ${date}).\nجدّده من تطبيقك في أمازون، واحفظ الجديد في /admin/integrations ← Amazon. السيستم هيختبره قبل الحفظ.`;
  if (!(await notifyOwner(text))) return; // not sent → retry on the next run
  await db.update(platformIntegrations)
    .set({ extra: sql`coalesce(${platformIntegrations.extra}, '{}'::jsonb) || jsonb_build_object('keyReminderStage', ${stage}::int)` })
    .where(eq(platformIntegrations.code, "AMAZON"));
}

/** A new secret was saved: restart the 180-day count and its reminders. */
export async function markAmazonSecretSaved(now = new Date()): Promise<void> {
  await db.update(platformIntegrations)
    .set({ extra: sql`(coalesce(${platformIntegrations.extra}, '{}'::jsonb) - 'keyReminderStage') || jsonb_build_object('secretSetAt', ${now.toISOString()}::text)` })
    .where(eq(platformIntegrations.code, "AMAZON"));
}
