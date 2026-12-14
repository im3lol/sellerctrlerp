import Link from "next/link";
import { getT } from "@/lib/i18n/server";
import { Icon } from "@/components/icon";

export type AttentionTile = { label: string; hint?: string; count: number; href: string; icon: string };

/** Odoo-style "needs attention" strip: amber tiles for pending work, each shown
 *  only when its count > 0 and linking to the relevant list. Renders nothing when
 *  there's nothing to act on. */
export async function NeedsAttention({ tiles }: { tiles: AttentionTile[] }) {
  const t = await getT();
  const shown = tiles.filter((it) => it.count > 0);
  if (shown.length === 0) return null;
  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {shown.map((it) => (
        <Link key={it.href} href={it.href} className="flex items-center gap-3 rounded-xl border border-amber-300/60 bg-amber-50 px-4 py-3 transition-colors hover:bg-amber-100 dark:border-amber-500/30 dark:bg-amber-500/10 dark:hover:bg-amber-500/20">
          <div className="flex size-10 items-center justify-center rounded-xl bg-amber-500/15 text-amber-700 dark:text-amber-400"><Icon name={it.icon} className="size-5" /></div>
          <div className="flex-1">
            <div className="text-sm font-medium">{t(it.label)}</div>
            {it.hint && <div className="text-xs text-muted-foreground">{t(it.hint)}</div>}
          </div>
          <span className="rounded-full bg-amber-500 px-2.5 py-0.5 text-sm font-bold text-amber-950 tabular-nums">{it.count.toLocaleString("ar-EG-u-nu-latn")}</span>
        </Link>
      ))}
    </div>
  );
}
