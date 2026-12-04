/** Normalize names for the tenant-local duplicate check (case and whitespace insensitive). */
export function normalizeUnitName(name: string): string {
  return name.trim().toLocaleLowerCase().replace(/\s+/g, "");
}

/** Build a compact, Latin-only code seed; callers add a suffix if the seed is taken. */
export function unitCodeSeed(nameEn: string, nameAr: string): string {
  const source = nameEn || nameAr;
  return source.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 10) || "UOM";
}

/** Keep the generated code unique without ever exceeding the database-facing ten-character limit. */
export function uniqueUnitCode(seed: string, existingCodes: Iterable<string>): string {
  const existing = new Set(Array.from(existingCodes, (code) => code.toUpperCase()));
  const base = seed.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 10) || "UOM";
  if (!existing.has(base)) return base;

  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const candidate = `${base.slice(0, 10 - suffix.length)}${suffix}`;
    if (!existing.has(candidate)) return candidate;
  }
}
