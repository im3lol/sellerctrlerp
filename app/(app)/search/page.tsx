import { itemHref } from "@/lib/erp/item-href";
import Link from "next/link";
import { fill } from "@/lib/i18n";
import { getT } from "@/lib/i18n/server";
import { redirect } from "next/navigation";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { withOrgScope } from "@/lib/db-scope";
import { items, customers, suppliers } from "@/db/schema";
import { getActiveOrg } from "@/lib/erp/org";
import { ErpPageHeader } from "@/components/erp/page-header";
import { Boxes, Users, Truck, FileText, Search as SearchIcon, type LucideIcon } from "lucide-react";
import { itemMatches } from "@/lib/erp/item-match";
import { partyMatches } from "@/lib/erp/search-terms";
import { searchDocuments, searchPermissions, notesSnippet, isolateNumbers, type DocHit } from "@/lib/erp/document-search";
import { formatDateAr } from "@/lib/format";

export const dynamic = "force-dynamic";

type Row = { id: string; code: string | null; name: string | null };
type Group = { key: string; title: string; icon: LucideIcon; href: (r: Row) => string; rows: Row[] };

export default async function SearchPage({ searchParams }: { searchParams: Promise<{ q?: string }> }) {
  const t = await getT();
  const { q } = await searchParams;
  const { user, org } = await getActiveOrg();
  if (!user || !org) redirect("/login?callbackUrl=/search");

  const query = (q ?? "").trim();

  const perms = query ? await searchPermissions(org.id, user) : new Set<string>();
  const { groups, docs }: { groups: Group[]; docs: DocHit[] } = query
    ? await withOrgScope(org.id, false, async () => {
        const [it, cu, su, docs] = await Promise.all([
          db.select({ id: items.id, code: items.code, name: items.nameAr }).from(items)
            .where(and(eq(items.organizationId, org.id), itemMatches(org.id, query))).limit(25),
          db.select({ id: customers.id, code: customers.code, name: customers.nameAr }).from(customers)
            .where(and(eq(customers.organizationId, org.id), partyMatches(customers, query))).limit(25),
          db.select({ id: suppliers.id, code: suppliers.code, name: suppliers.nameAr }).from(suppliers)
            .where(and(eq(suppliers.organizationId, org.id), partyMatches(suppliers, query))).limit(25),
          searchDocuments(org.id, query, perms, 25),
        ]);
        return { docs, groups: [
          { key: "items", title: "الأصناف", icon: Boxes, href: (r) => (r.code ? itemHref(r.code) : "/inventory/items"), rows: it },
          { key: "customers", title: "العملاء", icon: Users, href: () => `/sales/customers`, rows: cu },
          { key: "suppliers", title: "الموردون", icon: Truck, href: () => `/purchases/suppliers`, rows: su },
        ] };
      })
    : { groups: [], docs: [] };

  const total = groups.reduce((s, g) => s + g.rows.length, 0) + docs.length;

  return (
    <div className="space-y-6">
      <ErpPageHeader icon="Search" title={t("البحث")} subtitle={query ? fill(t("نتائج البحث عن «{0}»"), [`\u2068${query}\u2069`]) : t("ابحث عن صنف أو عميل أو مورّد أو مستند")} />

      {!query ? (
        <div className="rounded-xl border border-dashed py-16 text-center text-muted-foreground">
          <SearchIcon className="mx-auto mb-3 size-8 opacity-40" />
          {t("اكتب كلمة في خانة البحث بالأعلى — بنبحث في الأصناف بالاسم أو أي كود (SKU، ASIN، باركود…) أو كلمات منه، وفي العملاء والموردين بالاسم أو الكود أو التليفون، وفي المستندات بالرقم أو رقم الأوردر أو الملاحظات أو التعليقات.")}
        </div>
      ) : total === 0 ? (
        <div className="rounded-xl border border-dashed py-16 text-center text-muted-foreground">
          {fill(t("لا نتائج مطابقة لـ «{0}». جرّب كلمة أو كودًا مختلفًا."), [query])}
        </div>
      ) : (
        <div className="space-y-6">
          {groups.filter((g) => g.rows.length > 0).map((g) => (
            <section key={g.key}>
              <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold text-muted-foreground">
                <g.icon className="size-4" />{t(g.title)}
                <span className="tabular-nums">({g.rows.length}{g.rows.length === 25 ? "+" : ""})</span>
              </h2>
              <div className="overflow-hidden rounded-xl border">
                {g.rows.map((r, i) => (
                  <Link key={r.id} href={g.href(r)}
                    className={`flex items-center justify-between gap-3 px-4 py-2.5 text-sm hover:bg-accent ${i > 0 ? "border-t" : ""}`}>
                    <span className="min-w-0 truncate font-medium">{r.name ?? r.code ?? "—"}</span>
                    {r.code && <span className="shrink-0 font-mono text-xs text-muted-foreground" dir="ltr">{r.code}</span>}
                  </Link>
                ))}
              </div>
            </section>
          ))}
          {docs.length > 0 && (
            <section>
              <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold text-muted-foreground">
                <FileText className="size-4" />{t("المستندات")}
                <span className="tabular-nums">({docs.length}{docs.length === 25 ? "+" : ""})</span>
              </h2>
              <div className="overflow-hidden rounded-xl border">
                {docs.map((d, i) => {
                  const snippet = notesSnippet(d.notes, query);
                  return (
                    <Link key={d.href} href={d.href}
                      className={`flex items-center justify-between gap-3 px-4 py-2.5 text-sm hover:bg-accent ${i > 0 ? "border-t" : ""}`}>
                      <span className="min-w-0">
                        <span className="flex items-center gap-2">
                          <span className="font-mono font-medium" dir="ltr">{d.number}</span>
                          <span className="text-xs text-muted-foreground">{t(d.label)}</span>
                        </span>
                        {snippet && <span className="mt-0.5 block truncate text-xs text-muted-foreground">{isolateNumbers(snippet)}</span>}
                      </span>
                      <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{formatDateAr(d.date)}</span>
                    </Link>
                  );
                })}
              </div>
            </section>
          )}
        </div>
      )}
    </div>
  );
}
