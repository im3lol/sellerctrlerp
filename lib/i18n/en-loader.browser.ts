/**
 * The English dictionary in the browser: an empty table filled on demand. Arabic — the
 * default — never needs it, so it is a separate chunk fetched only when the locale is
 * English. `LocaleProvider` suspends on `loadEnglish()` before rendering in English, so by
 * the time any `t()` runs the table is full (and hydration still matches the server).
 */
export const EN: Record<string, string> = {};

let loaded = false;
let pending: Promise<void> | null = null;

export const englishReady = (): boolean => loaded;

export function loadEnglish(): Promise<void> {
  pending ??= import("./en").then((m) => {
    Object.assign(EN, m.EN);
    loaded = true;
  });
  return pending;
}
