import { and, or, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

/**
 * how a search box reads what was typed. Words, in any order: "ruby matte lipstick" finds
 * "Lipstick — Ruby Woo — Matte". Arabic is matched the way people type it: أ/إ/آ = ا, ة = ه, ى = ي, and case does not count.
 * Pure helpers (the SQL side folds the column the same way the JS side folds the words).
 */
const FROM = String.fromCharCode(0x623, 0x625, 0x622, 0x629, 0x649), TO = String.fromCharCode(0x627, 0x627, 0x627, 0x647, 0x64a); // hamza forms, taa marbuta, alif maqsura → bare alif, haa, yaa
export const foldText = (s: string) => s.toLowerCase().replace(/[أإآ]/g, "ا").replace(/ة/g, "ه").replace(/ى/g, "ي").replace(/[\u064B-\u0652\u0640]/g, "");

/** The words of a search, folded; the very short ones dropped unless they are all there is. At most 8. */
export function searchWords(query: string): string[] {
  const words = foldText(query).split(/[\s,،;؛|/\\()[\]{}"'«»—–]+/).map((w) => w.replace(/^[-.:]+|[-.:]+$/g, "")).filter(Boolean);
  const long = words.filter((w) => w.length >= 2);
  return [...new Set(long.length ? long : words)].slice(0, 8);
}

const esc = (w: string) => w.replace(/[\\%_]/g, (c) => `\\${c}`);
/** A column, folded like the words (lower case, hamza / taa marbuta / alif maqsura, no tashkeel). */
export const folded = (col: AnyPgColumn | SQL) =>
  sql`translate(regexp_replace(lower(coalesce(${col}, '')), '[\u064B-\u0652\u0640]', '', 'g'), ${FROM}, ${TO})`;

/** Every word is found in one of the columns (not necessarily the same one). */
export function allWordsIn(query: string, cols: (AnyPgColumn | SQL)[], more: (word: string) => SQL[] = () => []): SQL | undefined {
  const words = searchWords(query);
  if (!words.length || !cols.length) return undefined;
  return and(...words.map((w) => or(...cols.map((c) => sql`${folded(c)} LIKE ${`%${esc(w)}%`}`), ...more(w))!));
}

/** A customer or supplier: every word in the name, code, phone or e-mail; a phone typed with spaces or dashes still matches. */
export function partyMatches(t: { nameAr: AnyPgColumn; code: AnyPgColumn; phone: AnyPgColumn; email: AnyPgColumn }, query: string): SQL | undefined {
  const digits = query.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x660)).replace(/\D/g, "");
  const phone = digits.length >= 5 ? sql`regexp_replace(coalesce(${t.phone}, ''), '\\D', '', 'g') LIKE ${`%${digits}%`}` : undefined;
  const words = allWordsIn(query, [t.nameAr, t.code, t.phone, t.email]);
  return phone && words ? or(words, phone) : words ?? phone;
}
