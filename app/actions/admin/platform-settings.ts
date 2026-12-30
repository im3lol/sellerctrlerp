"use server";

import { and, eq, gte, sql } from "drizzle-orm";
import { withPlatformScope } from "@/lib/db-scope";
import { revalidatePath } from "@/lib/safe-revalidate";
import { db } from "@/lib/db";
import { platformSettings, platformIntegrations, platformCredentials, aiCaptures, organizations } from "@/db/schema";
import { requireCapability } from "@/lib/session";
import { decryptSecret, encryptSecret } from "@/lib/crypto";
import { isAiModel } from "@/lib/erp/ai-bill";
import { connectorConfigured } from "@/lib/saas/connector-configured";
import { sendEmail } from "@/lib/erp/email";
import { bustTelegramConfig, getTelegramConfig } from "@/lib/saas/telegram";
import { tg, webhookSecretForToken } from "@/lib/erp/telegram";
import { getT } from "@/lib/i18n/server";
import { isAmazonAppId } from "@/lib/erp/marketplace/amazon/constants";

const SINGLETON = "singleton";
type Res = { ok: true } | { error: string };

// ─────────────── Generic per-connector integration config (platform_integrations) ───────────────
// One save/read path for ANY marketplace connector; the fields shown come from the
// connector's configFields. Secrets encrypted; a blank secret keeps the stored value.
const TEXT_KEYS = ["clientId", "appId", "scopes", "apiVersion", "region", "redirectUri"] as const;
type TextKey = (typeof TEXT_KEYS)[number];

type IntegrationAdmin = {
  text: Record<TextKey, string>;
  has: { clientSecret: boolean; webhookSecret: boolean };
  enabled: boolean;
  configured: boolean;
};

/** Owner reads a connector's stored config — secrets never returned, only `has*`. */
export async function getIntegrationSettingsAdmin(code: string): Promise<IntegrationAdmin> {
  await requireCapability("employee.manage");
  const c = code.toUpperCase();
  const [row] = await withPlatformScope(() => db.select().from(platformIntegrations).where(eq(platformIntegrations.code, c)).limit(1));
  const dflt = c === "AMAZON" ? true : process.env[`${c}_ENABLED`] === "1";
  // "Set up" if app creds resolve (DB row OR env) OR a tenant is actually connected. Amazon's
  // LWA creds live in env and the connection lives in platform_credentials, so reading only the
  // platform_integrations row wrongly showed a live, connected Amazon as "غير مُعدّة / موقوفة".
  const [conn] = await withPlatformScope(() => db.select({ id: platformCredentials.id })
    .from(platformCredentials).where(eq(platformCredentials.provider, c.toLowerCase())).limit(1));
  const connected = !!conn;
  const configured = !!row?.clientSecret || !!row?.clientId || connected || (await connectorConfigured(c));
  return {
    text: {
      clientId: row?.clientId ?? "", appId: row?.appId ?? "", scopes: row?.scopes ?? "",
      apiVersion: row?.apiVersion ?? "", region: row?.region ?? "", redirectUri: row?.redirectUri ?? "",
    },
    has: { clientSecret: !!row?.clientSecret, webhookSecret: !!row?.webhookSecret },
    // A connected connector isn't "موقوفة" unless the owner explicitly turned it off (false).
    enabled: row?.enabled ?? (connected || dflt),
    configured,
  };
}

/**
 * Amazon's one app key serves every company, so a mistyped secret stops all syncing. When the
 * id or secret changes, Amazon must accept the pair first. Returns an error message, or null.
 */
async function rejectedAmazonKeys(clientId: string | undefined, secret: string | undefined): Promise<string | null> {
  const [row] = await withPlatformScope(() => db.select({ clientId: platformIntegrations.clientId, clientSecret: platformIntegrations.clientSecret })
    .from(platformIntegrations).where(eq(platformIntegrations.code, "AMAZON")).limit(1));
  const idChanged = clientId !== undefined && clientId.trim() !== (row?.clientId ?? "");
  if (!secret?.trim() && !idChanged) return null; // e.g. only the on/off switch changed
  // Same DB → env resolution as getAmazonConfig, applied to what the row WILL hold.
  const id = (clientId === undefined ? row?.clientId : clientId.trim()) || process.env.SPAPI_LWA_CLIENT_ID;
  const sec = secret?.trim() || (row?.clientSecret && decryptSecret(row.clientSecret)) || process.env.SPAPI_LWA_CLIENT_SECRET;
  if (!id || !sec) return null; // still half-configured, nothing to test
  const { checkClientCredentials } = await import("@/lib/erp/marketplace/amazon/lwa");
  const result = await checkClientCredentials(id, sec);
  if (result === "valid") return null;
  const t = await getT();
  return result === "invalid"
    ? t("أمازون رفضت المفتاح، فلم يُحفظ شيء. انسخ الـ Client ID والـ Client Secret كاملين من تطبيقك في أمازون وحاول مرة أخرى")
    : t("تعذّر اختبار المفتاح مع أمازون، فلم يُحفظ شيء. حاول مرة أخرى بعد قليل");
}

export type AmazonConnectionTest = {
  app: "valid" | "invalid" | "unknown";
  appIdOk: boolean;
  sellers: { company: string; status: "ok" | "reauth" | "error"; detail?: string }[];
};

/**
 * «اختبار الاتصال»: check the Amazon app keys with Amazon, then every connected company's
 * access end to end. Uses what's typed in the form, else what's saved (else env), and saves
 * nothing.
 */
export async function testAmazonConnectionAction(input: { clientId?: string; clientSecret?: string; appId?: string }): Promise<AmazonConnectionTest | { error: string }> {
  await requireCapability("employee.manage");
  const [row] = await withPlatformScope(() => db.select({ clientId: platformIntegrations.clientId, clientSecret: platformIntegrations.clientSecret, appId: platformIntegrations.appId })
    .from(platformIntegrations).where(eq(platformIntegrations.code, "AMAZON")).limit(1));
  const id = input.clientId?.trim() || row?.clientId || process.env.SPAPI_LWA_CLIENT_ID || "";
  const sec = input.clientSecret?.trim() || (row?.clientSecret && decryptSecret(row.clientSecret)) || process.env.SPAPI_LWA_CLIENT_SECRET || "";
  const appId = (input.appId ?? row?.appId ?? process.env.SPAPI_APP_ID ?? "").trim();
  if (!id || !sec) return { error: (await getT())("أدخل الـ Client ID والـ Client Secret الأول") };
  const { checkClientCredentials, checkSellerAccess } = await import("@/lib/erp/marketplace/amazon/lwa");
  const app = await checkClientCredentials(id, sec);
  const result: AmazonConnectionTest = { app, appIdOk: isAmazonAppId(appId), sellers: [] };
  if (app !== "valid") return result;
  const creds = await withPlatformScope(() => db.select({ company: organizations.nameAr, token: platformCredentials.refreshToken, region: platformCredentials.region })
    .from(platformCredentials).innerJoin(organizations, eq(organizations.id, platformCredentials.organizationId))
    .where(eq(platformCredentials.provider, "amazon")));
  result.sellers = await Promise.all(creds.map(async (c) => {
    const token = decryptSecret(c.token);
    if (!token) return { company: c.company, status: "error" as const, detail: "token" };
    return { company: c.company, ...(await checkSellerAccess(id, sec, token, c.region)) };
  }));
  return result;
}

/** Save a connector's config. Text fields set as-is; secret fields (clientSecret,
 *  webhookSecret) encrypted, a BLANK secret keeps the stored value. Upsert on code. */
export async function saveIntegrationSettingsAction(
  code: string,
  input: { text?: Partial<Record<TextKey, string>>; clientSecret?: string; webhookSecret?: string; enabled?: boolean },
): Promise<Res> {
  await requireCapability("employee.manage");
  const c = code.toUpperCase();
  try {
    if (c === "AMAZON" && input.text?.appId?.trim() && !isAmazonAppId(input.text.appId)) {
      return { error: (await getT())("الـ Application ID مش صحيح، فلم يُحفظ شيء. لازم يبدأ بـ amzn1.sp.solution وتنسخه من صفحة التطبيق في أمازون") };
    }
    if (c === "AMAZON") {
      const rejected = await rejectedAmazonKeys(input.text?.clientId, input.clientSecret);
      if (rejected) return { error: rejected };
    }
    const set: Record<string, unknown> = { code: c, updatedAt: new Date() };
    for (const k of TEXT_KEYS) if (input.text && k in input.text) set[k] = input.text[k]?.trim() || null;
    if (input.clientSecret?.trim()) set.clientSecret = encryptSecret(input.clientSecret.trim());
    if (input.webhookSecret?.trim()) set.webhookSecret = encryptSecret(input.webhookSecret.trim());
    if (input.enabled !== undefined) set.enabled = input.enabled;
    await withPlatformScope(() => db.insert(platformIntegrations).values(set as typeof platformIntegrations.$inferInsert).onConflictDoUpdate({ target: platformIntegrations.code, set }));
    if (c === "AMAZON" && set.clientSecret) {
      const { markAmazonSecretSaved } = await import("@/lib/saas/amazon-key-alerts");
      await withPlatformScope(() => markAmazonSecretSaved());
    }
    const { bustIntegrationConfig } = await import("@/lib/saas/integration-config");
    bustIntegrationConfig(c); // this process picks up the new config immediately
    revalidatePath("/admin/integrations");
    return { ok: true };
  } catch (e) {
    console.error("[integration-settings] save failed:", e);
    return { error: e instanceof Error ? e.message : "تعذّر حفظ الإعدادات" };
  }
}

/** Owner reads the xpay config — secrets are never returned, only whether they're set. */
export async function getXpaySettingsAdmin() {
  await requireCapability("employee.manage");
  const [row] = await withPlatformScope(() => db.select().from(platformSettings).limit(1));
  return {
    baseUrl: row?.xpayBaseUrl ?? "",
    publishableKey: row?.xpayPublishableKey ?? "", // public — safe to prefill
    hasSecretKey: !!row?.xpaySecretKey,
    hasWebhookSecret: !!row?.xpayWebhookSecret,
  };
}

/**
 * Save the xpay gateway config. Secrets are encrypted; a BLANK secret field keeps the
 * existing stored value (so the owner can edit the base URL without re-typing keys).
 * Returns a readable error instead of throwing so the form can surface it.
 */
export async function saveXpaySettingsAction(input: { secretKey?: string; publishableKey?: string; webhookSecret?: string; baseUrl?: string }): Promise<Res> {
  await requireCapability("employee.manage");
  try {
    const set: Record<string, unknown> = {
      id: SINGLETON,
      xpayBaseUrl: input.baseUrl?.trim() || null,
      xpayPublishableKey: input.publishableKey?.trim() || null, // public — prefilled by the form, so always set
      updatedAt: new Date(),
    };
    if (input.secretKey?.trim()) set.xpaySecretKey = encryptSecret(input.secretKey.trim());
    if (input.webhookSecret?.trim()) set.xpayWebhookSecret = encryptSecret(input.webhookSecret.trim());
    await withPlatformScope(() => db.insert(platformSettings).values(set).onConflictDoUpdate({ target: platformSettings.id, set }));
    revalidatePath("/admin/integrations");
    revalidatePath("/settings/subscription");
    return { ok: true };
  } catch (e) {
    console.error("[xpay-settings] save failed:", e);
    return { error: e instanceof Error ? e.message : "تعذّر حفظ الإعدادات" };
  }
}

/** Owner reads the SMTP email config — the password is never returned, only whether it's set. */
export async function getEmailSettingsAdmin() {
  await requireCapability("employee.manage");
  const [row] = await withPlatformScope(() => db.select().from(platformSettings).limit(1));
  return {
    host: row?.smtpHost ?? "",
    port: row?.smtpPort ?? 587,
    user: row?.smtpUser ?? "",
    from: row?.smtpFrom ?? "",
    fromName: row?.smtpFromName ?? "SellerCtrl",
    hasPass: !!row?.smtpPass,
  };
}

/**
 * Save the SMTP email config. The password is encrypted; a BLANK password keeps the
 * stored value. Everything else is set as given.
 */
export async function saveEmailSettingsAction(input: { host?: string; port?: number; user?: string; pass?: string; from?: string; fromName?: string }): Promise<Res> {
  await requireCapability("employee.manage");
  try {
    const set: Record<string, unknown> = {
      id: SINGLETON,
      smtpHost: input.host?.trim() || null,
      smtpPort: input.port && input.port > 0 ? Math.trunc(input.port) : null,
      smtpUser: input.user?.trim() || null,
      smtpFrom: input.from?.trim() || null,
      smtpFromName: input.fromName?.trim() || null,
      updatedAt: new Date(),
    };
    if (input.pass?.trim()) set.smtpPass = encryptSecret(input.pass.trim());
    await withPlatformScope(() => db.insert(platformSettings).values(set).onConflictDoUpdate({ target: platformSettings.id, set }));
    revalidatePath("/admin/integrations");
    return { ok: true };
  } catch (e) {
    console.error("[email-settings] save failed:", e);
    return { error: e instanceof Error ? e.message : "تعذّر حفظ الإعدادات" };
  }
}

/** Send a safe SMTP smoke test only to the signed-in platform administrator. */
export async function testEmailSettingsAction(): Promise<Res> {
  const user = await requireCapability("employee.manage");
  if (!user.email) return { error: "ليس لحسابك بريد إلكتروني لاستقبال رسالة الاختبار" };
  try {
    const t = await getT();
    const sent = await sendEmail({
      to: user.email,
      subject: `SellerCtrl — ${t("اختبار البريد الإلكتروني")}`,
      text: `${t("تم الاتصال بخادم البريد بنجاح.")} ${t("هذه رسالة اختبار من SellerCtrl.")}`,
      html: `<p>${t("تم الاتصال بخادم البريد بنجاح.")}</p><p>${t("هذه رسالة اختبار من SellerCtrl.")}</p>`,
    });
    return sent ? { ok: true } : { error: "تعذّر الإرسال. راجع بيانات SMTP أو كلمة مرور التطبيق." };
  } catch {
    return { error: "تعذّر الإرسال. راجع بيانات SMTP أو كلمة مرور التطبيق." };
  }
}

type TelegramAdmin = {
  hasBotToken: boolean;
  hasAlertChatId: boolean;
  botUsername: string | null;
  importedFromEnv: boolean;
};

/**
 * Show Telegram state without ever serializing its token/chat id to the browser.
 * Existing self-hosted env values are imported once, encrypted, on the first admin view;
 * this is intentionally automatic so a running installation needs no re-entry.
 */
export async function getTelegramSettingsAdmin(): Promise<TelegramAdmin> {
  await requireCapability("employee.manage");
  let importedFromEnv = false;
  let [row] = await withPlatformScope(() => db.select().from(platformSettings).limit(1));
  const set: Record<string, unknown> = { id: SINGLETON, updatedAt: new Date() };
  if (!row?.telegramBotToken && process.env.TELEGRAM_BOT_TOKEN) {
    set.telegramBotToken = encryptSecret(process.env.TELEGRAM_BOT_TOKEN);
    importedFromEnv = true;
  }
  if (!row?.telegramAlertChatId && process.env.TELEGRAM_CHAT_ID) {
    set.telegramAlertChatId = encryptSecret(process.env.TELEGRAM_CHAT_ID);
    importedFromEnv = true;
  }
  if (importedFromEnv) {
    await withPlatformScope(() => db.insert(platformSettings).values(set).onConflictDoUpdate({ target: platformSettings.id, set }));
    bustTelegramConfig();
    [row] = await withPlatformScope(() => db.select().from(platformSettings).limit(1));
  }

  const botToken = row?.telegramBotToken ? decryptSecret(row.telegramBotToken) : "";
  let botUsername: string | null = null;
  // `getMe` is a short, read-only confirmation. Failure is deliberately non-fatal: the
  // form still lets the owner save/correct settings.
  if (botToken) {
    const info = await tg("getMe", {});
    botUsername = (info?.result as { username?: string } | undefined)?.username ?? null;
  }
  return { hasBotToken: !!botToken, hasAlertChatId: !!(row?.telegramAlertChatId && decryptSecret(row.telegramAlertChatId)), botUsername, importedFromEnv };
}

/** Save encrypted Telegram bot settings. Blank inputs preserve already-saved values. */
export async function saveTelegramSettingsAction(input: { botToken?: string; alertChatId?: string }): Promise<Res> {
  await requireCapability("employee.manage");
  try {
    const set: Record<string, unknown> = { id: SINGLETON, updatedAt: new Date() };
    if (input.botToken?.trim()) set.telegramBotToken = encryptSecret(input.botToken.trim());
    if (input.alertChatId?.trim()) set.telegramAlertChatId = encryptSecret(input.alertChatId.trim());
    await withPlatformScope(() => db.insert(platformSettings).values(set).onConflictDoUpdate({ target: platformSettings.id, set }));
    bustTelegramConfig();
    revalidatePath("/admin/integrations");
    return { ok: true };
  } catch (e) {
    console.error("[telegram-settings] save failed:", e);
    return { error: e instanceof Error ? e.message : "تعذّر حفظ إعدادات تليجرام" };
  }
}

/** Send an explicit test only to the stored owner alert chat. */
export async function testTelegramSettingsAction(): Promise<Res> {
  await requireCapability("employee.manage");
  const cfg = await getTelegramConfig();
  if (!cfg.botToken || !cfg.alertChatId) return { error: "أكمل حفظ بوت تليجرام ومعرّف محادثة التنبيهات أولًا" };
  const sent = await tg("sendMessage", {
    chat_id: cfg.alertChatId,
    text: "✅ SellerCtrl: تم اختبار ربط تليجرام من لوحة الإدارة بنجاح.",
    disable_web_page_preview: true,
  });
  return sent?.ok ? { ok: true } : { error: "تعذّر إرسال الاختبار. تأكد أن الحساب بدأ محادثة مع البوت ومعرّف المحادثة صحيح." };
}

/** Register the secure inbound webhook using the saved bot token and public APP_URL. */
export async function configureTelegramWebhookAction(): Promise<Res> {
  await requireCapability("employee.manage");
  const cfg = await getTelegramConfig();
  if (!cfg.botToken) return { error: "احفظ رمز البوت أولًا" };
  const base = (process.env.APP_URL || "").replace(/\/$/, "");
  if (!base.startsWith("https://")) return { error: "يلزم APP_URL عام وآمن يبدأ بـ https:// لتفعيل Webhook تليجرام" };
  const result = await tg("setWebhook", {
    url: `${base}/api/telegram/webhook`,
    secret_token: webhookSecretForToken(cfg.botToken),
    allowed_updates: ["message", "callback_query"],
    drop_pending_updates: false,
  });
  return result?.ok ? { ok: true } : { error: "تعذّرت تهيئة Webhook. راجع اتصال السيرفر بعنوان التطبيق العام ثم حاول مرة أخرى." };
}

/** Owner reads the AI config — the key is never returned, only whether it's set. */
export async function getAiSettingsAdmin() {
  await requireCapability("employee.manage");
  return withPlatformScope(async () => {
    const [row] = await db.select().from(platformSettings).limit(1);
    const start = new Date(); start.setUTCDate(1); start.setUTCHours(0, 0, 0, 0);
    const [used] = await db.select({ n: sql<number>`count(*)::int` }).from(aiCaptures)
      .where(and(eq(aiCaptures.ownKey, false), eq(aiCaptures.status, "DONE"), gte(aiCaptures.createdAt, start)));
    return { model: row?.aiModel ?? "", monthlyLimit: row?.aiMonthlyLimit ?? 50, hasKey: !!row?.aiApiKey, usedThisMonth: used?.n ?? 0 };
  });
}

/** Save the AI config. A blank key keeps the stored one; no model = the feature is off. */
export async function saveAiSettingsAction(input: { apiKey?: string; model: string | null; monthlyLimit: number }): Promise<Res> {
  await requireCapability("employee.manage");
  if (input.model && !isAiModel(input.model)) return { error: "موديل غير معروف" };
  const key = input.apiKey?.trim();
  if (key && !key.startsWith("sk-ant-")) return { error: "ده مش شكل مفتاح Anthropic (بيبدأ بـ sk-ant-)" };
  const limit = Number.isFinite(input.monthlyLimit) ? Math.max(0, Math.trunc(input.monthlyLimit)) : 50;
  try {
    const set: Record<string, unknown> = { id: SINGLETON, aiModel: input.model || null, aiMonthlyLimit: limit, updatedAt: new Date() };
    if (key) set.aiApiKey = encryptSecret(key);
    await withPlatformScope(() => db.insert(platformSettings).values(set).onConflictDoUpdate({ target: platformSettings.id, set }));
    revalidatePath("/admin/integrations");
    return { ok: true };
  } catch (e) {
    console.error("[ai-settings] save failed:", e);
    return { error: e instanceof Error ? e.message : "تعذّر حفظ الإعدادات" };
  }
}
