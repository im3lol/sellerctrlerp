import "server-only";
import { LWA_TOKEN_URL, SPAPI_ENDPOINT, type Region } from "./constants";
import { getAmazonConfig } from "@/lib/saas/amazon-config";

// Login-with-Amazon (LWA) token exchange. The app-level client id/secret serve
// every tenant ("Public Solution Provider"); each tenant stores only its own
// refresh token (encrypted). Creds come from the DB singleton (owner sets them in
// /admin/integrations), env as fallback — see getAmazonConfig.

type TokenResponse = { access_token: string; refresh_token?: string; expires_in: number };

async function lwaToken(params: Record<string, string>): Promise<TokenResponse | { error: string; code?: string }> {
  const cfg = await getAmazonConfig();
  if (!cfg) return { error: "لم تُضبط بيانات تطبيق أمازون — اضبط المفاتيح من لوحة الأدمن (التكاملات)" };
  const res = await fetch(LWA_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...params, client_id: cfg.lwaClientId, client_secret: cfg.lwaClientSecret }),
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    // `code` = the raw LWA error (invalid_grant, invalid_client, ...) so the
    // client can classify revoked tokens.
    if (json?.error === "invalid_client") {
      const { reportAmazonKeyRejected } = await import("@/lib/saas/amazon-key-alerts");
      void reportAmazonKeyRejected();
    }
    return { error: json?.error_description || json?.error || `فشل تبادل التوكن (${res.status})`, code: json?.error };
  }
  return json as TokenResponse;
}

/** Exchange the one-time authorization code for a long-lived refresh token. */
export function exchangeCode(code: string, redirectUri: string) {
  return lwaToken({ grant_type: "authorization_code", code, redirect_uri: redirectUri });
}

/** Mint a short-lived access token from a stored refresh token. */
export function refreshAccessToken(refreshToken: string) {
  return lwaToken({ grant_type: "refresh_token", refresh_token: refreshToken });
}

/** Grantless token (client_credentials) — required by Notifications createDestination. */
export function grantlessToken(scope = "sellingpartnerapi::notifications") {
  return lwaToken({ grant_type: "client_credentials", scope });
}

/**
 * Ask Amazon whether a client id/secret pair is valid, BEFORE it is saved. A dummy refresh
 * token is enough: Amazon authenticates the app first, so a wrong pair answers
 * invalid_client and a right one gets as far as rejecting the token (invalid_grant).
 * "unknown" = Amazon was unreachable or answered something else, so nothing was proven.
 */
export async function checkClientCredentials(clientId: string, clientSecret: string): Promise<"valid" | "invalid" | "unknown"> {
  try {
    const res = await fetch(LWA_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: "Atzr|credential-check", client_id: clientId, client_secret: clientSecret }),
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
    const json = await res.json().catch(() => ({}));
    if (json?.error === "invalid_client") return "invalid";
    return res.ok || json?.error === "invalid_grant" ? "valid" : "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Prove one connected seller works end to end with the given app keys: mint an access
 * token from their refresh token, then make one cheap SP-API call. Read-only.
 * "reauth" = Amazon no longer honours this seller's authorization (they must reconnect).
 */
export async function checkSellerAccess(clientId: string, clientSecret: string, refreshToken: string, region: string): Promise<{ status: "ok" | "reauth" | "error"; detail?: string }> {
  try {
    const res = await fetch(LWA_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId, client_secret: clientSecret }),
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
    const json = await res.json().catch(() => ({}));
    if (json?.error === "invalid_grant") return { status: "reauth" };
    if (!res.ok || !json?.access_token) return { status: "error", detail: json?.error_description || json?.error || `LWA ${res.status}` };
    const base = SPAPI_ENDPOINT[region as Region] ?? SPAPI_ENDPOINT.eu;
    const sp = await fetch(`${base}/sellers/v1/marketplaceParticipations`, {
      headers: { "x-amz-access-token": json.access_token }, cache: "no-store", signal: AbortSignal.timeout(15_000),
    });
    return sp.ok ? { status: "ok" } : { status: "error", detail: `SP-API ${sp.status}` };
  } catch (e) {
    return { status: "error", detail: e instanceof Error ? e.message : "network" };
  }
}
