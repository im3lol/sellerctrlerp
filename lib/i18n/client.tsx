"use client";

import { createContext, use, useContext, useMemo } from "react";
import { englishReady, loadEnglish } from "#i18n-en";
import { DEFAULT_LOCALE, translator, type Locale, type T } from "@/lib/i18n";

const LocaleContext = createContext<Locale>(DEFAULT_LOCALE);

/** Put the server-resolved locale in reach of every client component. */
export function LocaleProvider({ locale, children }: { locale: Locale; children: React.ReactNode }) {
  // English: wait for the dictionary chunk before rendering, so client text matches the
  // server-rendered English. Arabic never loads it.
  if (locale === "en" && !englishReady()) use(loadEnglish());
  return <LocaleContext.Provider value={locale}>{children}</LocaleContext.Provider>;
}

export const useLocale = (): Locale => useContext(LocaleContext);

/** `const t = useT()` in a client component. */
export function useT(): T {
  const locale = useLocale();
  return useMemo(() => translator(locale), [locale]);
}
