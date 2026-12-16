"use client";

import { useEffect, useState } from "react";
import { canReloadForStaleDeploy, isStaleDeployError, reloadForStaleDeploy } from "@/lib/stale-deploy";
import { AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n/client";

export default function Error({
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
    <main className="flex min-h-screen flex-col items-center justify-center gap-6 p-8 text-center">
      <div className="grid size-16 place-items-center rounded-2xl bg-destructive/10 text-destructive">
        <AlertTriangle className="size-8" />
      </div>
      <div className="space-y-2">
        <h1 className="text-xl font-bold">{t("حدث خطأ غير متوقع")}</h1>
        <p className="text-muted-foreground">{t("نعتذر عن الإزعاج. يمكنك المحاولة مرة أخرى.")}</p>
      </div>
      <Button onClick={reset}>{t("إعادة المحاولة")}</Button>
    </main>
  );
}
