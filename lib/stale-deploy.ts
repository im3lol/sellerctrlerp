import { unstable_isUnrecognizedActionError } from "next/navigation";

/**
 * Errors that mean "this tab is running an older build than the server", not that the
 * page is broken: a server action the new build no longer has, a code chunk that was
 * replaced, or the proxy's answer while the app container was being swapped. A reload
 * fixes all of them, so the error page does that instead of asking the user to.
 */
export function isStaleDeployError(error: unknown): boolean {
  if (unstable_isUnrecognizedActionError(error)) return true;
  const e = error as { name?: string; message?: string } | null;
  const text = `${e?.name ?? ""} ${e?.message ?? ""}`;
  return /ChunkLoadError|Loading chunk [\w-]+ failed|Failed to fetch dynamically imported module|An unexpected response was received from the server|was not found on the server/i.test(text);
}

const KEY = "stale-deploy-reload-at";

/** True when a reload is allowed: not already tried in the last minute (no reload loop). */
export function canReloadForStaleDeploy(): boolean {
  try {
    return Date.now() - Number(sessionStorage.getItem(KEY) ?? 0) >= 60_000;
  } catch {
    return true; // No storage (private mode): one reload, then the error page if it recurs.
  }
}

export function reloadForStaleDeploy() {
  try { sessionStorage.setItem(KEY, String(Date.now())); } catch { /* see above */ }
  window.location.reload();
}
