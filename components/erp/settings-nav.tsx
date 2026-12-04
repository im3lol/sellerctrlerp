"use client";

import Link from "next/link";
import { useEffect, useRef } from "react";
import { useT } from "@/lib/i18n/client";
import { usePathname } from "next/navigation";
import { Icon } from "@/components/icon";
import type { SettingsGroup } from "@/lib/erp/settings-nav";
import { cn } from "@/lib/utils";

/**
 * The settings shell nav. Desktop: sticky grouped side list. Mobile: one
 * horizontal scrollable chip row (labels only — descriptions live on /settings).
 */
export function SettingsNav({ groups }: { groups: SettingsGroup[] }) {
  const t = useT();
  const pathname = usePathname();
  const mobileNavRef = useRef<HTMLDivElement>(null);
  const active = (href: string) => pathname === href || pathname.startsWith(href + "/");

  useEffect(() => {
    mobileNavRef.current?.querySelector<HTMLElement>("[data-active='true']")?.scrollIntoView({
      block: "nearest",
      inline: "center",
    });
  }, [pathname]);

  return (
    <>
      {/* Mobile: chips */}
      <div className="relative -mx-1 lg:hidden">
        <div ref={mobileNavRef} className="flex flex-nowrap gap-1.5 overflow-x-auto px-1 pb-1">
          <Chip href="/settings" label={t("الرئيسية")} icon="Settings" active={pathname === "/settings"} />
          {groups.flatMap((g) => g.items).map((it) => (
            <Chip key={it.href} href={it.href} label={t(it.label)} icon={it.icon} active={active(it.href)} newTab={it.newTab} />
          ))}
        </div>
        <div aria-hidden className="pointer-events-none absolute inset-y-0 start-0 w-8 bg-gradient-to-r from-background rtl:bg-gradient-to-l" />
        <div aria-hidden className="pointer-events-none absolute inset-y-0 end-0 w-8 bg-gradient-to-l from-background rtl:bg-gradient-to-r" />
      </div>

      {/* Desktop: grouped side nav */}
      <aside className="sticky top-20 hidden w-60 shrink-0 lg:block">
        <Link
          href="/settings"
          className={cn(
            "mb-3 flex items-center gap-2.5 rounded-xl px-3 py-2 text-sm font-semibold transition-colors",
            pathname === "/settings" ? "bg-primary text-primary-foreground" : "hover:bg-accent",
          )}
        >
          <Icon name="Settings" className="size-4 shrink-0" />{t("الإعدادات")}
        </Link>
        <nav className="space-y-4">
          {groups.map((g) => (
            <div key={g.heading}>
              <div className="px-3 pb-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{t(g.heading)}</div>
              <div className="space-y-0.5">
                {g.items.map((it) => {
                  const isActive = active(it.href);
                  return (
                    <Link
                      key={it.href}
                      href={it.href}
                      target={it.newTab ? "_blank" : undefined}
                      rel={it.newTab ? "noopener noreferrer" : undefined}
                      className={cn(
                        "flex items-center gap-2.5 rounded-lg px-3 py-1.5 text-sm transition-colors",
                        isActive ? "bg-primary/10 font-medium text-primary" : "text-foreground/80 hover:bg-accent hover:text-foreground",
                      )}
                    >
                      <Icon name={it.icon} className="size-4 shrink-0" />
                      <span className="flex-1 truncate">{t(it.label)}</span>
                      {it.external && <Icon name="ArrowUpLeft" className="size-3 shrink-0 text-muted-foreground" />}
                    </Link>
                  );
                })}
              </div>
            </div>
          ))}
        </nav>
      </aside>
    </>
  );
}

function Chip({ href, label, icon, active, newTab }: { href: string; label: string; icon: string; active: boolean; newTab?: boolean }) {
  return (
    <Link
      href={href}
      target={newTab ? "_blank" : undefined}
      rel={newTab ? "noopener noreferrer" : undefined}
      data-active={active}
      className={cn(
        "flex shrink-0 whitespace-nowrap items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors",
        active ? "border-primary bg-primary text-primary-foreground" : "bg-card hover:bg-accent",
      )}
    >
      <Icon name={icon} className="size-3.5" />{label}
    </Link>
  );
}
