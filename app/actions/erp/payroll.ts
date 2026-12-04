"use server";

import { capPayrollDeductions, inclusiveOverlapDays, unpaidLeaveDeduction } from "@/lib/erp/payroll-calc";
import { round2 } from "@/lib/erp/money";
import { withOrgScope } from "@/lib/db-scope";
import { revalidatePath } from "@/lib/safe-revalidate";
import { and, eq, gte, lte, inArray } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  employees, payrollRuns, payrollLines, accounts, leaveRequests,
  organizationMembers, 
} from "@/db/schema";
import { postEntry } from "@/lib/erp/posting";
import { nextDocumentNumber } from "@/lib/erp/sequence";
import { authorizeErp, type ActionState } from "@/lib/erp/action-auth";

const n = (v: unknown) => Number(v ?? 0);

// ── GL account helpers ────────────────────────────────────────

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Resolve or auto-create a GL account by code for the org. */
async function ensureAccount(
  tx: Tx,
  orgId: string,
  code: string,
  nameAr: string,
  type: "ASSET" | "LIABILITY" | "EQUITY" | "REVENUE" | "EXPENSE",
  normalBalance: "DEBIT" | "CREDIT",
): Promise<string> {
  const [existing] = await tx
    .select({ id: accounts.id })
    .from(accounts)
    .where(and(eq(accounts.organizationId, orgId), eq(accounts.code, code)))
    .limit(1);
  if (existing) return existing.id;

  const [created] = await tx
    .insert(accounts)
    .values({ organizationId: orgId, code, nameAr, type, normalBalance, isLeaf: true })
    .returning({ id: accounts.id });
  return created.id;
}

// ── Employee actions ──────────────────────────────────────────

export type EmployeeInput = {
  id?: string;
  userId?: string | null; // null → payroll-only employee with no system login
  fullName?: string; // required when there is no userId
  employeeCode?: string;
  position?: string;
  department?: string;
  payType: "MONTHLY" | "HOURLY";
  basicSalary: number;
  allowances?: number;
  deductions?: number;
  taxRate?: number;
  hiredAt?: string;
  notes?: string;
};

export async function upsertEmployeeAction(input: EmployeeInput): Promise<ActionState> {
  const auth = await authorizeErp("hr.create");
  if ("error" in auth) return auth;

  return withOrgScope(auth.orgId, false, async () => {
    const userId = input.userId || null;
    const fullName = input.fullName?.trim() || null;
    if (!userId && !fullName) return { error: "أدخل اسم الموظف" };

    const values = {
      organizationId: auth.orgId,
      userId: userId as `${string}-${string}-${string}-${string}-${string}` | null,
      fullName,
      employeeCode: input.employeeCode?.trim() || null,
      position: input.position?.trim() || null,
      department: input.department?.trim() || null,
      payType: input.payType,
      basicSalary: String(Math.max(0, input.basicSalary)),
      allowances: String(Math.max(0, input.allowances ?? 0)),
      deductions: String(Math.max(0, input.deductions ?? 0)),
      taxRate: String(Math.max(0, Math.min(100, input.taxRate ?? 0))),
      hiredAt: input.hiredAt ? new Date(input.hiredAt) : null,
      notes: input.notes?.trim() || null,
      updatedAt: new Date(),
    };

    if (input.id) {
      await db
        .update(employees)
        .set(values)
        .where(and(eq(employees.id, input.id), eq(employees.organizationId, auth.orgId)));
    } else if (!userId) {
      // Payroll-only employee (no system user) — just insert the record.
      await db.insert(employees).values(values);
    } else {
      // Onboarding a new employee: ensure the user is a member of this org first,
      // otherwise they wouldn't appear anywhere (HR requires org membership). Give
      // a minimal "viewer" ERP role; the admin can raise it from the user page.
      const [member] = await db.select({ id: organizationMembers.id }).from(organizationMembers)
        .where(and(eq(organizationMembers.organizationId, auth.orgId), eq(organizationMembers.userId, userId))).limit(1);
      if (!member) {
        await db.insert(organizationMembers).values({ organizationId: auth.orgId, userId, role: "viewer" });
      }
      await db.insert(employees).values(values);
    }

    revalidatePath("/hr/employees");
    revalidatePath("/hr"); // headcount + payroll cost on the module overview
    return { ok: true };
  });
}

export async function toggleEmployeeActiveAction(id: string): Promise<ActionState> {
  const auth = await authorizeErp("hr.create");
  if ("error" in auth) return auth;

  return withOrgScope(auth.orgId, false, async () => {
    const [emp] = await db.select({ isActive: employees.isActive })
      .from(employees)
      .where(and(eq(employees.id, id), eq(employees.organizationId, auth.orgId)))
      .limit(1);
    if (!emp) return { error: "الموظف غير موجود" };

    await db.update(employees).set({ isActive: !emp.isActive, updatedAt: new Date() })
      .where(eq(employees.id, id));

    revalidatePath("/hr/employees");
    revalidatePath("/hr"); // activating/deactivating changes the active headcount
    return { ok: true };
  });
}

// ── Payroll Run actions ───────────────────────────────────────

export type PayrollRunInput = {
  periodStart: string;
  periodEnd: string;
  paymentDate?: string;
  notes?: string;
};

export async function createPayrollRunAction(input: PayrollRunInput): Promise<ActionState & { id?: string; number?: string }> {
  const auth = await authorizeErp("hr.create");
  if ("error" in auth) return auth;

  return withOrgScope(auth.orgId, false, async () => {
    const periodStart = new Date(input.periodStart);
    const periodEnd   = new Date(input.periodEnd);
    if (isNaN(periodStart.getTime()) || isNaN(periodEnd.getTime())) {
      return { error: "تاريخ الفترة غير صحيح" };
    }
    // Filter attendance by the DATE column, inclusive — comparing the timestamptz
    // clockIn against `new Date("2026-07-31")` (UTC midnight) dropped every hour
    // worked on the last day of the period.
    const startStr = periodStart.toISOString().slice(0, 10);
    const endStr = periodEnd.toISOString().slice(0, 10);

    // Load active employees
    const emps = await db
      .select()
      .from(employees)
      .where(and(eq(employees.organizationId, auth.orgId), eq(employees.isActive, true)));

    if (emps.length === 0) return { error: "لا يوجد موظفون نشطون — أضف موظفًا أولاً" };

    // For HOURLY employees: sum totalSeconds from attendance in the period
    const attendanceMap = new Map<string, number>(); // userId → total seconds
    const hourlyIds = emps.filter((e) => e.payType === "HOURLY").map((e) => e.userId).filter((id): id is string => !!id);
    if (hourlyIds.length > 0) {
      const { attendance } = await import("@/db/schema");
      // Scope the read to THIS run's hourly employees in SQL (was: fetch every user's
      // rows in range, filter in JS). ponytail: attendance is keyed by user_id only, has
      // no organization_id and no app write-path (dormant time-clock table). So a user who
      // is hourly in two orgs would have one global clock stream both payrolls count — a
      // real double-count that can't be split without an org column. Add org_id +
      // RLS policy WHEN a clock-in feature is built; migrating a table nothing writes is
      // premature. Until then the inArray keeps each run to its own employees' rows.
      const rows = await db
        .select({ userId: attendance.userId, totalSeconds: attendance.totalSeconds })
        .from(attendance)
        .where(
          and(
            eq(attendance.organizationId, auth.orgId),
            inArray(attendance.userId, hourlyIds),
            gte(attendance.workDate, startStr),
            lte(attendance.workDate, endStr),
          ),
        );
      for (const r of rows) {
        if (r.userId) {
          attendanceMap.set(r.userId, (attendanceMap.get(r.userId) ?? 0) + r.totalSeconds);
        }
      }
    }

    // Approved UNPAID leave in the period → prorate MONTHLY salaries. (HOURLY already
    // only pays clocked hours, so an unpaid absence is reflected by the missing time.)
    const periodDays = inclusiveOverlapDays(periodStart, periodEnd, periodStart, periodEnd);
    const unpaidDaysByEmp = new Map<string, number>(); // employeeId → unpaid days in period
    const unpaidLeaves = await db
      .select({ employeeId: leaveRequests.employeeId, startDate: leaveRequests.startDate, endDate: leaveRequests.endDate })
      .from(leaveRequests)
      .where(and(
        eq(leaveRequests.organizationId, auth.orgId),
        eq(leaveRequests.leaveType, "UNPAID"),
        eq(leaveRequests.status, "APPROVED"),
        lte(leaveRequests.startDate, periodEnd),
        gte(leaveRequests.endDate, periodStart),
      ));
    for (const lv of unpaidLeaves) {
      const days = inclusiveOverlapDays(new Date(lv.startDate), new Date(lv.endDate), periodStart, periodEnd);
      if (days > 0) unpaidDaysByEmp.set(lv.employeeId, (unpaidDaysByEmp.get(lv.employeeId) ?? 0) + days);
    }

    // Compute per-employee figures
    const lines = emps.map((emp) => {
      let basic = n(emp.basicSalary);
      let hoursWorked: number | null = null;

      if (emp.payType === "HOURLY") {
        const seconds = (emp.userId ? attendanceMap.get(emp.userId) : 0) ?? 0;
        hoursWorked = seconds / 3600;
        basic = hoursWorked * n(emp.basicSalary); // basicSalary = hourly rate
      } else {
        const unpaidDays = unpaidDaysByEmp.get(emp.id) ?? 0;
        if (unpaidDays > 0) basic = Math.max(0, round2(basic - unpaidLeaveDeduction(basic, unpaidDays, periodDays)));
      }

      const allowances  = n(emp.allowances);
      const grossPay    = basic + allowances;
      const taxAmount   = Math.round(grossPay * (n(emp.taxRate) / 100) * 100) / 100;
      // Cap deductions at gross so net never clamps to 0 while the deduction total
      // still counts the full amount — that unbalances the run's JE (Audit#17).
      const capped      = capPayrollDeductions(grossPay, n(emp.deductions), taxAmount);
      const deductions  = capped.deductions;
      const netPay      = capped.net;

      return {
        organizationId: auth.orgId,
        employeeId: emp.id,
        userId: emp.userId,
        basicSalary: String(basic),
        allowances: String(allowances),
        grossPay: String(grossPay),
        deductions: String(deductions),
        taxAmount: String(taxAmount),
        netPay: String(netPay),
        hoursWorked: hoursWorked != null ? String(hoursWorked) : null,
      };
    });

    const totalGross      = lines.reduce((s, l) => s + n(l.grossPay), 0);
    const totalAllowances = lines.reduce((s, l) => s + n(l.allowances), 0);
    const totalDeductions = lines.reduce((s, l) => s + n(l.deductions) + n(l.taxAmount), 0);
    const totalNet        = lines.reduce((s, l) => s + n(l.netPay), 0);

    const created = await db.transaction(async (tx) => {
      // "PY" not "PR" — "PR" is مرتجع شراء; sharing the counter interleaved the
      // two series and could reset payroll numbers below existing ones. See lib/erp/doc-types.ts.
      const number = await nextDocumentNumber(tx, auth.orgId, "PY", periodStart.getFullYear());
      const [run] = await tx
        .insert(payrollRuns)
        .values({
          organizationId: auth.orgId,
          number,
          periodStart,
          periodEnd,
          paymentDate: input.paymentDate ? new Date(input.paymentDate) : null,
          status: "DRAFT",
          totalGross:      String(totalGross),
          totalAllowances: String(totalAllowances),
          totalDeductions: String(totalDeductions),
          totalNet:        String(totalNet),
          notes: input.notes?.trim() || null,
          createdById: auth.userId,
        })
        .returning({ id: payrollRuns.id });

      await tx.insert(payrollLines).values(
        lines.map((l) => ({ ...l, payrollRunId: run.id })),
      );
      return { id: run.id, number };
    });

    revalidatePath("/hr/payroll");
    return { ok: true, id: created.id, number: created.number };
  });
}

export async function confirmPayrollRunAction(id: string): Promise<ActionState> {
  const auth = await authorizeErp("hr.post");
  if ("error" in auth) return auth;

  return withOrgScope(auth.orgId, false, async () => {
    const [run] = await db
      .select()
      .from(payrollRuns)
      .where(and(eq(payrollRuns.id, id), eq(payrollRuns.organizationId, auth.orgId)))
      .limit(1);

    if (!run) return { error: "مسير الرواتب غير موجود" };
    if (run.status !== "DRAFT") return { error: "لا يمكن ترحيل مسير غير مسودة" };

    const totalGross = n(run.totalGross);
    if (totalGross === 0) return { error: "مسير الرواتب فارغ (إجمالي المرتبات = صفر)" };

    const now = new Date();

    try {
      await db.transaction(async (tx) => {
        // Auto-create standard payroll GL accounts if they don't exist
        const salaryExpId = await ensureAccount(tx, auth.orgId, "5401", "مرتبات وأجور",       "EXPENSE",   "DEBIT");
        const benefitsId  = await ensureAccount(tx, auth.orgId, "5402", "بدلات ومزايا",        "EXPENSE",   "DEBIT");
        const payableId   = await ensureAccount(tx, auth.orgId, "2201", "مرتبات مستحقة الدفع", "LIABILITY", "CREDIT");
        const deductId    = await ensureAccount(tx, auth.orgId, "2202", "استقطاعات مستحقة",    "LIABILITY", "CREDIT");

        const totalBasic     = n(run.totalGross) - n(run.totalAllowances);
        const totalAllowance = n(run.totalAllowances);
        const totalNet       = n(run.totalNet);
        const totalDed       = n(run.totalDeductions);

        const postLines = [
          { accountId: salaryExpId, debit: totalBasic,     credit: 0,            description: "أجور أساسية" },
          ...(totalAllowance > 0 ? [{ accountId: benefitsId, debit: totalAllowance, credit: 0, description: "بدلات ومزايا" }] : []),
          { accountId: payableId,   debit: 0,               credit: totalNet,     description: "صافي مستحق للموظفين" },
          ...(totalDed > 0 ? [{ accountId: deductId, debit: 0, credit: totalDed, description: "استقطاعات ضريبية وتأمينات" }] : []),
        ];

        const period = `${run.periodStart.toLocaleDateString("ar-EG-u-nu-latn", { month: "long", year: "numeric" })}`;
        const jeId = await postEntry(tx, {
          orgId: auth.orgId,
          date: run.paymentDate ?? now,
          sourceType: "PAYROLL_RUN",
          sourceId: run.id,
          description: `مسير الرواتب — ${period}`,
          journalType: "GENERAL",
          userId: auth.userId,
          lines: postLines,
        });

        await tx
          .update(payrollRuns)
          .set({ status: "POSTED", journalEntryId: jeId, postedById: auth.userId, postedAt: now, updatedAt: now })
          .where(eq(payrollRuns.id, run.id));
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : "تعذّر ترحيل مسير الرواتب";
      return { error: msg.includes("unique") || msg.includes("23505") ? "مسير الرواتب مُرحّل بالفعل" : msg };
    }

    revalidatePath("/hr/payroll");
    revalidatePath(`/hr/payroll/${run.number}`);
    return { ok: true };
  });
}

export async function reversePayrollRunAction(id: string, reason: string): Promise<ActionState> {
  const auth = await authorizeErp("hr.post");
  if ("error" in auth) return auth;

  return withOrgScope(auth.orgId, false, async () => {
    const [run] = await db
      .select()
      .from(payrollRuns)
      .where(and(eq(payrollRuns.id, id), eq(payrollRuns.organizationId, auth.orgId)))
      .limit(1);

    if (!run) return { error: "مسير الرواتب غير موجود" };
    if (run.status !== "POSTED") return { error: "يمكن عكس المرسلة فقط" };

    const now = new Date();

    await db.transaction(async (tx) => {
      // Reverse the GL entry
      const salaryExpId = await ensureAccount(tx, auth.orgId, "5401", "مرتبات وأجور",       "EXPENSE",   "DEBIT");
      const benefitsId  = await ensureAccount(tx, auth.orgId, "5402", "بدلات ومزايا",        "EXPENSE",   "DEBIT");
      const payableId   = await ensureAccount(tx, auth.orgId, "2201", "مرتبات مستحقة الدفع", "LIABILITY", "CREDIT");
      const deductId    = await ensureAccount(tx, auth.orgId, "2202", "استقطاعات مستحقة",    "LIABILITY", "CREDIT");

      const totalBasic     = n(run.totalGross) - n(run.totalAllowances);
      const totalAllowance = n(run.totalAllowances);
      const totalNet       = n(run.totalNet);
      const totalDed       = n(run.totalDeductions);

      const reverseLines = [
        { accountId: salaryExpId, debit: 0,               credit: totalBasic,     description: "عكس أجور أساسية" },
        ...(totalAllowance > 0 ? [{ accountId: benefitsId, debit: 0, credit: totalAllowance, description: "عكس بدلات" }] : []),
        { accountId: payableId,   debit: totalNet,         credit: 0,              description: "عكس مرتبات مستحقة" },
        ...(totalDed > 0 ? [{ accountId: deductId, debit: totalDed, credit: 0, description: "عكس استقطاعات" }] : []),
      ];

      await postEntry(tx, {
        orgId: auth.orgId,
        date: now,
        sourceType: "PAYROLL_REVERSAL",
        sourceId: run.id,
        description: `عكس مسير الرواتب ${run.number} — ${reason}`,
        journalType: "GENERAL",
        userId: auth.userId,
        lines: reverseLines,
      });

      await tx
        .update(payrollRuns)
        .set({ status: "REVERSED", updatedAt: now })
        .where(eq(payrollRuns.id, run.id));
    });

    revalidatePath("/hr/payroll");
    revalidatePath(`/hr/payroll/${run.number}`);
    return { ok: true };
  });
}
