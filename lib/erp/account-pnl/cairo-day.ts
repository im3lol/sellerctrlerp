export const CAIRO_TZ = "Africa/Cairo";

/**
 * Returns Cairo's UTC offset in minutes at the given instant.
 */
export function cairoOffsetMinutes(at: Date): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: CAIRO_TZ,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(at);

  const map = new Map<string, string>();
  for (const part of parts) {
    if (part.type !== "literal") {
      map.set(part.type, part.value);
    }
  }

  const y = Number(map.get("year")!);
  const m = Number(map.get("month")!) - 1;
  const d = Number(map.get("day")!);
  const h = Number(map.get("hour")!);
  const min = Number(map.get("minute")!);
  const sec = Number(map.get("second")!);

  // Build the wall-clock time as a UTC timestamp
  const wall = Date.UTC(y, m, d, h, min, sec);
  return Math.round((wall - at.getTime()) / 60000);
}

/**
 * Returns the Cairo calendar day for a given instant as "YYYY-MM-DD".
 */
export function cairoDay(at: Date): string {
  const offset = cairoOffsetMinutes(at);
  const utcTime = at.getTime() + offset * 60000;
  const d = new Date(utcTime);
  const y = d.getUTCFullYear();
  const m = (d.getUTCMonth() + 1).toString().padStart(2, "0");
  const day = d.getUTCDate().toString().padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** 00:00 Cairo of a calendar day (month 0-based, day may overflow — Date.UTC normalises it). */
function cairoMidnight(y: number, m: number, d: number): Date {
  const utcMidnight = Date.UTC(y, m, d);
  // First guess with the offset at UTC midnight, then use the offset in force at that guess (DST changes at night).
  const guess = utcMidnight - cairoOffsetMinutes(new Date(utcMidnight)) * 60000;
  return new Date(utcMidnight - cairoOffsetMinutes(new Date(guess)) * 60000);
}

function parseDay(ymd: string): [number, number, number] {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) throw new Error("تاريخ غير صالح");
  const [y, m, d] = ymd.split("-").map(Number);
  const back = new Date(Date.UTC(y, m - 1, d));
  if (back.getUTCMonth() !== m - 1 || back.getUTCDate() !== d) throw new Error("تاريخ غير صالح");
  return [y, m - 1, d];
}

/**
 * Returns the UTC instant of 00:00 Cairo on the given day.
 */
export function cairoDayStart(ymd: string): Date {
  return cairoMidnight(...parseDay(ymd));
}

/**
 * Returns the range of UTC instants covering the Cairo day interval.
 */
export function cairoRange(from: string, to: string): { from: Date; to: Date } {
  const startFrom = cairoDayStart(from);
  const [y, m, d] = parseDay(to);
  const endTo = new Date(cairoMidnight(y, m, d + 1).getTime() - 1);
  if (startFrom > endTo) throw new Error("بداية الفترة بعد نهايتها");
  return { from: startFrom, to: endTo };
}

/**
 * Returns the UTC range covering an entire Cairo month.
 */
export function cairoMonthRange(month: string): { from: Date; to: Date } {
  if (!/^\d{4}-\d{2}$/.test(month) || Number(month.slice(5)) < 1 || Number(month.slice(5)) > 12) {
    throw new Error("شهر غير صالح");
  }
  const [yStr, mStr] = month.split("-");
  const y = Number(yStr);
  const m = Number(mStr) - 1;
  // First day of month
  const firstDay = `${y}-${mStr.padStart(2, "0")}-01`;
  // Last day: compute next month first day then subtract one ms
  const nextMonth = new Date(Date.UTC(y, m + 1, 1));
  const lastDayUtc = nextMonth.getTime() - 1;
  const lastDayDate = new Date(lastDayUtc);
  const lastY = lastDayDate.getUTCFullYear();
  const lastM = (lastDayDate.getUTCMonth() + 1).toString().padStart(2, "0");
  const lastD = lastDayDate.getUTCDate().toString().padStart(2, "0");
  const lastDay = `${lastY}-${lastM}-${lastD}`;

  return cairoRange(firstDay, lastDay);
}
