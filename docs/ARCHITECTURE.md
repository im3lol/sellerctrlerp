# Architecture

How Ctrl ERP is put together, for engineers picking up the project. Start with the
[README](../README.md) for setup; this document explains the *why* and the domain rules.

- [Big picture](#big-picture)
- [Multi-tenancy](#multi-tenancy)
- [Auth & authorization](#auth--authorization)
- [Accounting engine](#accounting-engine)
- [Inventory](#inventory)
- [The document cycle](#the-document-cycle)
- [Amazon / marketplace integration](#amazon--marketplace-integration)
- [Data layer & migrations](#data-layer--migrations)
- [Conventions & gotchas](#conventions--gotchas)
- [Deployment](#deployment)

---

## Big picture

A single Next.js 16 app is both frontend and backend:

- **Server Components** render pages and read data directly through Drizzle.
- **Server Actions** (`app/actions/**`, all `"use server"`) are the write layer.
- **`lib/erp/**`** holds the domain logic that actions and pages call. This is where the
  accounting/inventory rules live — keep business logic here, not in components.

Request flow for a typical ERP page:

```
proxy.ts (auth gate)
  → app/(app)/erp/<module>/page.tsx  (Server Component)
      → requireErpModule("<permission>")     // resolves active org + guards access
      → drizzle query scoped by organization_id
  → user submits a form → app/actions/erp/<x>.ts
      → authorizeErp("<permission>")          // re-checks on the write path
      → db.transaction(...) → lib/erp/posting.ts / inventory.ts
```

`proxy.ts` (formerly `middleware.ts`; renamed per Next 16) is the app-wide auth gate:
unauthenticated → `/login?callbackUrl=…`, authenticated users are bounced off the
landing/login pages to `/dashboard`.

---

## Multi-tenancy

One deployment serves many tenants. The tenant is an **organization**.

- Every ERP table has an `organization_id`. **Every query must filter by it.** Missing
  an org filter is the recurring bug class (IDOR / cross-tenant leakage).
- The **active org** is stored in the `erp_org` cookie. A user can belong to several orgs
  (`organization_members`) and switch between them via the org switcher in the topbar.
- `lib/erp/org.ts`:
  - `getActiveOrg()` — resolves the current org from the cookie.
  - `requireErpModule(permission)` — the page guard: resolves the org, checks the ERP
    role **and** the tenant's module entitlement, and redirects if either fails. Returns
    `{ orgId, role }`.
- **Module entitlements** (`lib/erp/entitlements.ts`, `org_subscriptions`): each tenant is
  subscribed to a subset of modules (`ALL_MODULES` in `lib/erp/module-list.ts`). Guards and
  navigation both consult `getEnabledModules(orgId)` so a tenant only sees what it pays for.

On the write side, `authorizeErp(permission)` in `app/actions/erp/*` does the equivalent
check for server actions and returns `{ orgId, userId, role }` for scoping + audit stamps.

---

## Auth & authorization

Two independent layers:

1. **OS auth (Auth.js v5).** `users` table, credentials provider (login by username **or**
   email), JWT sessions. `lib/session.ts` exposes `requireUser()` and
   `requireCapability(cap)`. Global roles + their capabilities live in `lib/rbac.ts`
   (`system_admin`, `ops_manager`, `team_lead`, `employee`, `client`). This gates OS-level
   things (user admin) and top-level nav visibility (`erp.*` capabilities).
2. **ERP org roles.** Within an org, `organization_members.role` + `lib/erp/permissions.ts`
   drive fine-grained ERP permissions (`sales.confirm`, `accounting.post`, …), enforced by
   `requireErpModule` / `authorizeErp`.

`auth.config.ts` is the DB-free slice used by `proxy.ts` (runs on the nodejs runtime).
`auth.ts` extends it with the Credentials provider whose `authorize()` touches Postgres and
verifies the password (`lib/erp/password.ts` supports bcrypt + legacy scrypt with rehash).

---

## Accounting engine

Double-entry, and **the general ledger is only ever written by one function**:
`postEntry(tx, { orgId, date, sourceType, sourceId, description, journalType, lines })` in
`lib/erp/posting.ts`.

- **Balanced or it throws.** Debits must equal credits, validated in integer cents to avoid
  float drift.
- **Double-post-proof.** A unique index on `(organization_id, source_type, source_id)` means a
  second post of the same source document raises a unique violation that **rolls the whole
  transaction back** — the double-post is impossible. Note it is *not* a silent no-op: a retry
  surfaces an error, so callers that expect idempotent retries must catch it (or the source
  action re-checks status first).
- **Numbered** `JV-YYYY-NNNN` via the atomic `nextDocumentNumber` sequence.
- **Reversible.** `reverseEntry` writes a mirror entry (swaps Dr/Cr); originals are never
  deleted or mutated.
- Posting respects the **fiscal period** — a `CLOSED` period rejects new entries.

Reports (`lib/erp/financials.ts`) aggregate posted lines: trial balance, income statement,
balance sheet, plus AR/AP aging and the general ledger drill-down.

### Chart of accounts (codes referenced throughout the code)

The base chart a new tenant starts with is defined in `lib/erp/default-chart.ts`:

| Code | Account | | Code | Account |
|------|---------|-|------|---------|
| 1101 | Cash              | | 2101 | Accounts payable (موردون) |
| 1102 | Bank              | | 2102 | Output VAT |
| 1103 | Accounts receivable (العملاء) | | 2103 | Goods received not invoiced (GRNI) |
| 1104 | Inventory         | | 4101 | Sales revenue |
| 1107 | Input VAT         | | 4102 | Sales returns (مردودات المبيعات) |
| | | | 5101 | COGS |

The Amazon module additionally **auto-creates on first use** (not part of the base chart):
`1108` Amazon clearing (رصيد أمازون الوسيط) and `5203` Amazon fees (رسوم أمازون) — see
`ensureAmazonAccounts` in `app/actions/erp/amazon-settlement.ts`.

Account resolution goes through `lib/erp/accounting-config.ts::resolveAccountIds`, which lets
a tenant remap the default code for any role (e.g. a different bank account) via
`accounting_configurations` — an empty config yields the defaults above.

---

## Inventory

Perpetual, weighted-average cost. **Stock only ever moves through one function**:
`postStockMovement(tx, …)` in `lib/erp/inventory.ts`.

- Types `IN` / `OUT` / `ADJ`, each updating a running `balance_quantity` / `balance_value`.
- **Negative stock is rejected** (`allowNegative` defaults false) — an OUT beyond on-hand throws.
- `currentStock(orgId, itemId, warehouseId)` returns on-hand qty + weighted-average cost.
- **Hard invariant:** the GL inventory account (1104) balance always equals the sum of the
  stock ledger's `balance_value`. The `scripts/checks/chk-*` scripts assert this.
- **Rounding:** every movement's value (`total_cost`, and so `balance_value`) is rounded to
  2 dp, the same as journal amounts; unit costs and quantities stay at 4 dp. A journal line
  that moves 1104 because of a stock movement must use the returned `totalCost` (or a sum
  of them), never its own `qty × cost`. An issue that takes the quantity to exactly 0 also
  takes the remaining value, so empty stock never carries a residual. Movements written
  before this rule may still hold 4-dp values.
- **Availability / reservations** (`lib/erp/availability.ts`): available = on-hand − reserved,
  where reserved = undelivered quantity of open sales orders. Saving/confirming an order that
  exceeds availability warns which orders hold the stock but still reserves; delivery (stock OUT)
  hard-blocks it because negative stock is rejected.

The GL side (COGS) and the stock side are posted together but by their respective engines —
`postStockMovement` never touches the GL directly and `postEntry` never touches stock.

---

## The document cycle

Governed by `docs/ERP_DOCUMENT_CYCLE_MASTER_PLAN_AR.md` (the authoritative spec). Rules:

- **Save = Draft.** Creating a document has no GL/stock/balance effect.
- **Confirm = post.** A manual, atomic, idempotent action posts the effects and flips status
  `Draft → Confirmed/Posted`. Confirmed documents are immutable — correct them by
  cancel/reverse, never by editing.
- **No auto-chaining.** The next document in a chain is created by an explicit action, not a
  side effect. Documents link to their source (`document_links` + FK columns).
- **Partial execution.** Deliver/receive/invoice part of an order; status becomes
  `Partially …` until complete. Backorders are tracked per line.

### Sales flow

```
Sales Order ──confirm──▶ Delivery Note ──▶ Sales Invoice
 (reserve stock)        (stock OUT @ WAC   (Dr 1103 AR / Cr 4101
                         + COGS Dr 5101/    revenue / Cr 2102 VAT)
                         Cr 1104)
```

Returns reverse the chain: a **credit note** (مرتجع فاتورة) reverses revenue/VAT/AR, and a
**delivery return** (مرتجع إذن صرف) restocks + reverses COGS and drops the order's delivered
quantity. Purchases mirror this (PO → GRN → purchase invoice; GRNI account 2103 clears on
invoicing).

**PO origin-country charges:** `purchase_orders.origin_cost_input` keeps the original
document-currency lines and order-level charges/discounts. `allocateOriginCosts` distributes
by net goods value, base quantity, or explicit item amounts. Stored PO `unitPrice` is the
base-currency price **after** this allocation, so GRN, partial receipts, invoice and GRNI
share the same cost even when receipt freight is overridden. Editing must use the original
snapshot, never reapply costs to stored loaded prices. Supplier catalog/next-order defaults
use the original price, excluding these one-off charges. Origin tax here is non-recoverable;
recoverable VAT remains the existing separate tax flow. International landed-cost vouchers
are unchanged and must not duplicate these charges. Legacy orders have a null snapshot.
The PO editor applies charges only through its explicit Distribution button: draft charge
inputs are separate from the last applied shares, and stale allocations block saving.
`allocateOriginShares` / `originDisplayLines` project the snapshot into shipping, discount,
non-recoverable origin tax and other-cost cells for the form, detail and print views. These
display amounts must not be sent back as original inputs (that would double-load costs),
nor posted as recoverable VAT. The stored valuation representation above is unchanged.

Every lifecycle action writes to the append-only **audit log** (`lib/erp/audit.ts`,
`audit_logs`), visible at `/erp/audit`.

---

## Amazon / marketplace integration

Sellers live on Amazon; the ERP ingests two Amazon reports.

1. **Orders report** → `app/actions/erp/amazon-import.ts` + `lib/erp/amazon-import.ts`.
   One sales order per Amazon order (`channel=AMAZON`, `external_order_id`, deduped). SKU/ASIN
   resolve to items via `item_codes`. A `Shipped` order auto-runs order → delivery → posted
   invoice, so **revenue is recognized at the invoice**. Unmatched SKUs are reported and linked
   via the bulk SKU linker.
2. **Settlement report** ("Transaction view") → `app/actions/erp/amazon-settlement.ts`.
   Stored per line (`marketplace_settlement_txns`), deduped, and posted as **one aggregated
   journal** for released rows: Dr clearing (1108) + Dr fees (5203) + Dr bank (1102 transfers)
   + **Cr receivable (1103)**. It *collects* the AR the invoices created — it does **not**
   re-recognize revenue (that would double-count). Each `Refund` row auto-runs the full return
   cycle (credit note + delivery return), idempotent via `sales_return_id`.

---

## Data layer & migrations

- **Schema is code.** `db/schema.ts` (OS tables: `users`, `attendance`) re-exports
  `db/erp.ts` (all ERP tables). Money is `numeric`, PKs are `text`/uuid.
- **Migrations.** `db/migrations/` is the canonical history, and `meta/_journal.json` is
  what drizzle actually reads — **a `.sql` file that isn't in the journal does not exist**.
  Workflow: edit the schema → `npm run db:generate` → review the SQL → `npm run db:migrate`
  → `npm run db:rls`. Hand-written SQL is fine (most of 0052+ is) as long as it's
  idempotent and gets its own journal entry.
- **Never `drizzle-kit push` against a database with real data.** Push mutates the schema
  without leaving a migration behind; that is how the chain silently drifted 46 files out
  of date (reconciled in `0098_push_drift.sql`). `db:migrate` is the only write path.
- **Order matters on a fresh database:** `db:migrate` applies `db/rls/00-appuser.sql`
  first, because migrations from 0055 on `GRANT` to the `appuser` role; policies and
  triggers come after in `db:rls` since they reference the finished tables.
- **Adopting a database built by the old push flow** (complete schema, empty
  `drizzle.__drizzle_migrations`): run `npm run db:baseline` **once** before the first
  `db:migrate`, or migrate replays from 0000 and fails on `CREATE TABLE` — the early
  drizzle-generated files have no `IF NOT EXISTS`. Baseline only writes drizzle's
  bookkeeping rows; it never touches the schema, and it refuses to double-stamp.
- `db/seed.ts` builds a demo tenant: users, chart of accounts, warehouses, and a set of
  sample documents that leave the books balanced.
- `scripts/migrations/` holds *historical* one-off patches applied before the schema
  stabilized — already applied everywhere, kept for traceability. Don't re-run them.

---

## Conventions & gotchas

- **Latin digits only.** Never Arabic-Indic (٠١٢٣). Money → `toLocaleString("ar-EG-u-nu-latn")`,
  dates → `en-GB` (DD/MM/YYYY). `scripts/utils/scan-ar-digits.mjs` enforces it.
- **No `export type { X }` from `"use server"` files.** It compiles and works in dev but the
  Turbopack **production** build turns the re-export into a runtime `ReferenceError` on the
  first server-action call. Import the type directly where it's used.
- **Entity pickers are searchable comboboxes** (`CellCombobox`/`FormCombobox`), not `<select>`.
  Enums / short fixed lists stay as selects.
- **Public item URLs use the item code.** Build detail/edit links with
  `lib/erp/item-href.ts`, including search results, report links and post-save navigation.
  Resolve page parameters with `itemCodeParam` inside the authorized tenant scope:
  legacy UUID bookmarks redirect to the current code and foreign-tenant ids return 404.
  Database relations and write actions continue to use immutable internal ids.
- **New purchase/sales documents follow the Draft→Confirm + recall-form pattern** and branch
  accounting by source — see `docs/ERP_DOCUMENT_CYCLE_MASTER_PLAN_AR.md`.

---

## Deployment

### Topology

Everything is one self-hosted stack. Cutover from Vercel + Supabase completed 2026-08-18;
verified from the public internet with no `x-vercel-*` header on any hostname:

| Host | Serves |
|------|--------|
| `sellerctrl.com`, `www.sellerctrl.com` | landing / marketing, and `/login` into the app |
| `app.sellerctrl.com` | the same app |

All three are the **same container**. A Cloudflare tunnel (`~/.cloudflared/config.yml`,
three ingress rules → `http://127.0.0.1:3001`) fronts it; the DNS records are CNAMEs to the
tunnel. The app image serves the landing page at `/` and the ERP behind `/login`, so no
split origin is needed.

TTFB through the tunnel is ~250ms, of which the container accounts for ~17ms — the rest is
the Cloudflare edge round trip, because the origin is a workstation behind a quick tunnel.
Moving the stack onto a real host removes it; nothing in the app is responsible for it.

The one target:

- **Docker (self-hosted).** The only supported target.
  `docker/docker-compose.yml` runs Postgres + MinIO + the app. The app image ships the
  **host-built** `.next/standalone` bundle. `scripts/deploy.sh` is the one-shot flow
  (build → migrate → RLS → swap → health gate with auto-rollback); the manual equivalent:

  ```bash
  NODE_OPTIONS=--max-old-space-size=6144 npx next build          # host build (in-Docker OOMs)
  cp -r .next/static .next/standalone/.next/ \
    && cp -r public .next/standalone/ \
    && cp .env .next/standalone/.env
  docker compose -f docker/docker-compose.yml --profile app up -d --build app worker
  ```

Env is validated at boot by `lib/env.ts` — `DATABASE_URL` + `AUTH_SECRET` are required;
missing optional vars only warn.


### Page-level form actions

Place Save, Cancel and other document-level commands at the beginning of the form,
using `components/erp/page-actions.tsx`. Keep native submit buttons inside their
owning `<form>` so browser validation, Server Actions and `useFormStatus` retain
normal semantics. Long document forms with an existing action-bearing CardHeader
use a sticky header below the 64px application topbar. Wrap actions on small
screens. Row controls, filters and contextual dialog actions stay with their
context. Do not move controls using DOM manipulation or duplicate save handlers.

Landed-cost pickers hide fully costed receipts and previously costed receipt/item/
warehouse groups by default, including positive allocations reserved in active
DRAFT vouchers. Partial receipts remain available for their untouched lines.
Explicit receipt/item searches can reveal history for additional costs. Selected
historical lines remain visible when clearing search; bulk selection affects only
visible lines and never silently replaces the selection. Existing draft lines
remain visible while editing. CANCELLED vouchers and zero allocations do not
hide untouched lines. Metadata includes older receipts so search is not limited
to the newest 200; at most 200 receipts may be loaded into a single voucher.

Buy Box monitoring keeps all seven data columns in a horizontally scrollable table,
with full wrapped product names, 56–64px contained images, internal item codes and
seller SKUs. Status badges and loss timestamps are separate to avoid clipping.
The application layout also includes inactive Amazon platforms that have saved
offers in the active company; these receive a monitoring-only navigation shortcut.
This does not activate the platform, enable synchronization or bypass permissions.
Active Amazon navigation is identified by integration type (including custom codes).

### Partial goods receipts and editable drafts

`/purchases/orders/<number>/receive` opens the same goods receipt form as the new
receipt page, preloaded from the order. Nothing is selected automatically: users
select arrived products, review images and quantities, and choose warehouses/lots.
Unselected products stay open on the purchase order. Receipt quantities retain up
to four decimal places. Saved receipts stay DRAFT until explicit confirmation.

Drafts can be edited at `/purchases/receipts/<number>/edit`, from both the receipt
header and the list row menu, with `purchases.receive` permission. Saving preserves
the receipt number, line IDs for retained items, currency/rate and existing VAT/
freight snapshots. It does not post stock or GL, or advance order received counts.
Changes are audited. A receipt row lock and optimistic updatedAt check serialize
edits, serial staging and confirmation; confirmed receipts are immutable. Staged
serials are retained, and removing their item or reducing below their count is
blocked until the serial list is corrected. Confirmation rechecks the draft version
and remaining order quantity before posting. Duplicate item lines on legacy orders
are rejected explicitly instead of being silently received twice.
