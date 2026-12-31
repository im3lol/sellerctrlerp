import { or, sql, type SQL } from "drizzle-orm";
import { items, itemCodes } from "@/db/schema";
import { normalizeCode } from "@/lib/erp/item-codes";
import { allWordsIn } from "@/lib/erp/search-terms";

/**
 * "Find me this product" — the one definition of what an item search matches, so every
 * box in the app answers the same way.
 *
 * A trader does not hold one identifier for a product. The label carries a barcode, the
 * supplier's invoice carries their SKU, Amazon carries an ASIN, the carton carries an
 * EAN — and the internal code is the one number nobody outside the office knows. Typing
 * any of them, or part of the name, has to find the item.
 *
 * Every external identifier lives in `item_codes`, one row per code, already normalised
 * to A-Z0-9 (`normalizeCode`) — so a barcode typed with spaces or dashes still matches.
 *
 * the name side is by words, in any order, each found in the name, brand, description, variation or a code
 * ("روج روبي ماط" finds "Lipstick — Ruby Woo — Matte" if those words are in it; أ/ا, ة/ه don't count).
 *
 * EXISTS rather than fetching ids first: it composes into any query the caller is
 * already building. Pass the ORG — `item_codes` is a tenant table and the subquery must be scoped.
 */
export function itemMatches(orgId: string, query: string): SQL | undefined {
  const q = query.trim();
  if (!q) return undefined;
  const codeHas = (norm: string) => sql`EXISTS (
      SELECT 1 FROM ${itemCodes}
      WHERE ${itemCodes.itemId} = ${items.id}
        AND ${itemCodes.organizationId} = ${orgId}
        AND ${itemCodes.normalizedCode} LIKE ${`%${norm}%`}
    )`;
  const conds: (SQL | undefined)[] = [
    sql`${items.code} ILIKE ${`%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`}`,
    allWordsIn(q, [items.nameAr, items.code, items.brand, items.description, items.variationValue], (w) => {
      const n = normalizeCode(w);
      return n.length >= 3 ? [codeHas(n)] : [];
    }),
  ];
  // The whole term as one code, typed with spaces or dashes — only when it looks like one (no other letters, and a
  // digit or a single word): "وعد B0ABC" must not become the code "B0ABC".
  const norm = normalizeCode(q);
  if (norm && /^[A-Za-z0-9\s\-_./#]+$/.test(q) && (/\d/.test(q) || !/\s/.test(q))) conds.push(codeHas(norm));
  return or(...conds.filter((c): c is SQL => !!c));
}
