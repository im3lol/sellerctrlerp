"use client";

import { useTransition } from "react";
import { useRouter } from "next/navigation";
import { useT } from "@/lib/i18n/client";
import { fill } from "@/lib/i18n";
import { toast } from "@/lib/i18n/toast";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/icon";
import { confirm } from "@/components/erp/confirm";
import { getSalesOrderChainAction, cancelSalesOrderChainAction, type ChainStepKind } from "@/app/actions/erp/sales-order-chain";

const STEP_LABEL: Record<ChainStepKind, string> = {
  "return-reverse": "عكس مرتجع البيع {0}",
  "return-delete": "حذف مسودة المرتجع {0}",
  "receipt-reverse": "عكس سند القبض {0}",
  "receipt-delete": "حذف مسودة سند القبض {0}",
  "invoice-cancel": "إلغاء الفاتورة {0}",
  "invoice-delete": "حذف مسودة الفاتورة {0}",
  "delivery-cancel": "إلغاء إذن الصرف {0} (البضاعة ترجع المخزن)",
  "delivery-delete": "حذف مسودة إذن الصرف {0}",
  "order-cancel": "إلغاء أمر البيع {0}",
};

/**
 * «إلغاء السلسلة كلها»: shows every document hanging off the order, newest first,
 * and undoes them in that order after one confirmation.
 */
export function SalesOrderChainCancel({ orderId }: { orderId: string }) {
  const t = useT();
  const router = useRouter();
  const [pending, start] = useTransition();

  const go = () =>
    start(async () => {
      const r = await getSalesOrderChainAction(orderId);
      if (!r.plan) { toast.error(r.error ?? t("تعذّر التنفيذ")); return; }
      const { plan } = r;
      if (plan.blockers.length) {
        await confirm({
          title: t("لا يمكن إلغاء السلسلة"),
          description: plan.blockers.map((b) => `• ${fill(t(b.text), [b.number])}`).join("\n"),
          confirmText: t("حسنًا"),
        });
        return;
      }
      if (!plan.steps.length) { toast.error(t("الأمر ملغي بالفعل")); return; }
      const ok = await confirm({
        danger: true,
        title: fill(t("إلغاء سلسلة الأمر {0}"), [plan.orderNumber]),
        description: `${t("هيتم الإلغاء بالترتيب ده (من آخر مستند لأوله):")}\n${plan.steps
          .map((s, i) => `${i + 1}. ${fill(t(STEP_LABEL[s.kind]), [s.number])}`)
          .join("\n")}\n\n${t("القيود الأصلية بتفضل في الدفاتر ويتعمل قصادها قيود عكسية، فالأثر النهائي صفر.")}`,
        confirmText: t("ألغِ السلسلة كلها"),
      });
      if (!ok) return;
      const res = await cancelSalesOrderChainAction(orderId);
      if (res.ok) { toast.success(fill(t("تم إلغاء السلسلة كلها ({0} مستند)"), [res.done ?? 0])); }
      else toast.error(res.error ?? t("تعذّر التنفيذ"));
      router.refresh();
    });

  return (
    <Button size="sm" variant="outline" disabled={pending} onClick={go}
      className="text-destructive hover:text-destructive">
      <Icon name={pending ? "Loader2" : "Undo2"} className={pending ? "size-4 animate-spin" : "size-4"} />
      {t("إلغاء السلسلة كلها")}
    </Button>
  );
}
