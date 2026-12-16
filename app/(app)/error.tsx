"use client";

import { useEffect, useState } from "react";
import { canReloadForStaleDeploy, isStaleDeployError, reloadForStaleDeploy } from "@/lib/stale-deploy";
import { useT } from "@/lib/i18n/client";
import Link from "next/link";
import { AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";

/**
 * Error boundary for the authenticated app area. Renders inside the shell so a
 * single page crash keeps the sidebar/topbar and lets the user retry or navigate
 * away instead of losing the whole screen.
 */
export default function AppError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const t = useT();
  // A tab from before the last deploy: reload into the new version rather than show an error.
  const [reloading] = useState(() => isStaleDeployError(error) && canReloadForStaleDeploy());
  useEffect(() => {
    if (reloading) { reloadForStaleDeploy(); return; }
    console.error(error);
  }, [error, reloading]);
  if (reloading) {
    return <p role="status" className="p-8 text-center text-sm text-muted-foreground">{t("تم تحديث النظام — جارٍ تحميل النسخة الجديدة…")}</p>;
  }

  return (
    <div className="flex min-h-[60vh] flex-col items-center justify-center gap-5 p-8 text-center">
      <div className="grid size-14 place-items-center rounded-2xl bg-destructive/10 text-destructive">
        <AlertTriangle className="size-7" />
      </div>
      <div className="space-y-1">
        <h2 className="text-lg font-bold">{t("تعذّر عرض هذه الصفحة")}</h2>
        <p className="text-sm text-muted-foreground">{t("حدث خطأ أثناء تحميل البيانات. حاول مرة أخرى، فإن تكرّر فراجع المدخلات.")}</p>
        {error.digest && <p className="font-mono text-xs text-muted-foreground/60">{error.digest}</p>}
      </div>
      <div className="flex gap-2">
        <Button onClick={reset}>{t("إعادة المحاولة")}</Button>
        <Button variant="outline" asChild><Link href="/apps">{t("التطبيقات")}</Link></Button>
      </div>
    </div>
  );
}
