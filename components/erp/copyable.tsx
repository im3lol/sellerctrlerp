"use client";

import { useState } from "react";
import { useT } from "@/lib/i18n/client";
import { toast } from "@/lib/i18n/toast";
import { Icon } from "@/components/icon";
import { cn } from "@/lib/utils";

/** Inline text that copies to the clipboard on click, with a brief ✓ feedback. */
export function Copyable({ text, className, children }: { text: string; className?: string; children?: React.ReactNode }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      toast.success("تم النسخ");
      setTimeout(() => setCopied(false), 1200);
    } catch {
      toast.error("تعذّر النسخ");
    }
  };
  return (
    <button type="button" onClick={copy} title={t("اضغط للنسخ")} className={cn("inline-flex items-center gap-1.5 rounded transition-colors hover:text-primary", className)}>
      {children ?? text}
      <Icon name={copied ? "Check" : "Copy"} className={cn("size-3.5", copied ? "text-emerald-700 dark:text-emerald-400" : "text-muted-foreground")} />
    </button>
  );
}
