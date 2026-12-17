/**
 * One-off: post released marketplace settlements (same postSettlements the «ترحيل» button
 * runs) as a named member, inside the tenant scope. Refund rows become DRAFT returns for
 * the trader's receipt decision — nothing about them is confirmed here.
 *   DATABASE_URL=… npx tsx --tsconfig tsconfig.script.json scripts/post-marketplace-settlements.ts <orgId> <userId>
 */
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { withOrgScope, withPlatformScope } from "@/lib/db-scope";
import { users } from "@/db/schema";
import { runWithErpContext } from "@/lib/erp/erp-context";
import { getMemberAccess } from "@/lib/erp/auth-guard";
import { postSettlements } from "@/lib/erp/settlement-core";
import type { SessionUser } from "@/lib/session";

async function main() {
  const [orgId, userId] = process.argv.slice(2);
  const access = await withPlatformScope(async () => {
    const [u] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!u) throw new Error("user not found");
    return getMemberAccess(orgId, { id: u.id, role: u.role } as SessionUser);
  });
  const ctx = { userId, orgId, role: access.role!, permissions: new Set<string>(access.permissions) };
  const r = await runWithErpContext(ctx, () => withOrgScope(orgId, false, () => postSettlements(orgId, userId)));
  console.log(JSON.stringify(r, null, 2));
}
main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
