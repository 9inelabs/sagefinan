# CLAUDE.md

Read [`SPEC.md`](SPEC.md) and [`design/ui-draft.html`](design/ui-draft.html)
before doing anything else in this repo. `design/ui-draft.html` is the
authoritative design reference — when a screen you're building doesn't match
it, the prototype wins, not your judgement.

## Stack

Next.js 15 (App Router), TypeScript, Tailwind CSS v4. Supabase for Postgres,
Auth, Storage — plain SQL migrations in `supabase/migrations/`, no ORM. Types
generated with `supabase gen types typescript --linked > lib/supabase/database.types.ts`
after every schema change. Deployed to Vercel (from phase 8).

## Conventions

- **Data access**: privileged reads/writes happen in Server Actions using
  `lib/supabase/admin.ts` (service role key, bypasses RLS) — every such
  action must check the caller's role/permission in application code first.
  `lib/supabase/server.ts` (anon key + cookies) is for reading the signed-in
  user's own session/profile, respecting RLS. `lib/supabase/client.ts` (anon
  key) is the only Supabase client ever sent to the browser.
- **Auth/authorization**: `middleware.ts` handles authentication only
  (redirects signed-out users to `/login`, signed-in users away from
  `/login`). Authorization (role checks) happens per-page via
  `getCurrentProfile()` + `requireRole()` in `lib/auth/profile.ts` — see any
  file under `app/(app)/*/page.tsx` for the pattern.
- **Nav**: `lib/nav.ts` is the single source of truth for sidebar items and
  which roles see them. Add a route there, not just in `app/(app)/`.
- **Design tokens**: defined once in `app/globals.css` (`:root` CSS vars +
  Tailwind `@theme inline`). Never hardcode a hex colour, radius, or font
  size in a component — use the theme tokens (`bg-ink`, `text-brand`,
  `bg-brand-bright`, `border-n200`, `rounded`, `rounded-premium`,
  `text-xs`/`sm`/`base`/`xl`/`2xl`, `tabular-nums`) — see SPEC.md's Design
  tokens section for the current dark + green system.
  Never use `font-semibold`/`font-bold` classes — weights are 400/500 only,
  by convention (not build-enforced).
- **Movements are immutable**: no code should ever UPDATE or DELETE a
  `movements` row — RLS has no such policy for anyone, by design. Corrections
  go through `adjustments`.
- **Balance queries**: always go through `get_department_balance(department_id,
  as_at_date)` — never hand-roll a movement sum elsewhere.
- **Business day vs. created_at**: every write that touches `movements` /
  `count_sessions` must take an explicit `business_day` / `as_at_date` field
  from the caller (defaulting to today in the UI), never derive it from
  `now()`.
- **Multi-row atomic writes**: a Server Action calling `admin.from(...)` twice
  is two separate statements, not one transaction. When several rows must
  change together or not at all (reassigning the central store, committing a
  CSV import), write a plpgsql function and call it via `.rpc()` — a single
  function call is one implicit transaction, so an unhandled exception partway
  through rolls back everything the function already did. See
  `admin_set_central_store()` / `admin_import_products()`
  (`20260721140000_admin_phase2.sql`).
- **Admin-only pages**: use `if (profile.role !== "ADMIN") return <AccessDenied />;`,
  not `requireRole()` (which redirects to `/`) — a non-admin hitting the URL
  directly must see an explicit "you don't have access" screen, not a silent
  bounce. `requireRole()` (redirect-based) is still correct inside Server
  Actions, since there's no page to render there.

## Phase log

**Phase 1 — Foundation, schema, auth, PWA shell, design system.** Scaffolded
Next.js 15.5.20 (pinned, not 16) + Tailwind v4 + TypeScript. Wrote the full
initial migration (`20260721121600_initial_schema.sql`): all 8 tables, 4
enums, the requisition two-sided check constraint + `validate_movement`
trigger (enforces which side must be central store — a plain CHECK can't do
cross-table lookups), RLS on every table with role-scoped policies, and two
helper functions `app_current_role()`/`app_current_department_id()` (named
with an `app_` prefix because `current_role` collides with a built-in
Postgres SQL construct — this cost one failed `db push` to discover). Wrote
`get_department_balance()` (`20260721121900_balance_function.sql`) — computes
opening/received/issued/closing qty + value per product from movements,
generic across department types via the to/from-department-id convention (see
SPEC.md). Both migrations applied to the linked remote project via
`supabase db push`; types generated via `supabase gen types`.

Set up `@supabase/ssr`-based auth: browser/server/admin clients, session-
refresh middleware, login page + sign-in/sign-out Server Actions. Built the
app shell (`components/app-shell/`): desktop sidebar + `<900px` slide-out
drawer (the prototype itself doesn't implement the drawer — it just hides the
sidebar with no replacement — so the drawer UI is a phase-1 addition, not a
faithful reproduction of anything in the HTML file), header with hamburger +
title/subtitle, nav filtered by role. Dashboard (`/`) reproduces the
prototype's sample figures verbatim for ADMIN/AUDITOR; STOREKEEPER/
DEPARTMENT_USER get a minimal placeholder home instead. All 8 other nav
routes exist with role guards and "Coming in phase N" placeholder content.

PWA: manifest (`public/manifest.webmanifest`), hand-rolled placeholder icons
(192/512/maskable/apple-touch, solid ink background + teal mark — generated
via a raw PNG writer since no image library was available; replace with the
real logo before shipping), service worker (`public/sw.js`) caching static
assets only (style/script/image/font destinations) — navigation and data
requests always hit the network, no offline data path, per spec.

Seed data: `supabase/seed.sql` (departments, products, product_assignments —
fixed UUIDs, pure SQL, run via `supabase db query --linked -f supabase/seed.sql`)
plus `scripts/seed-admin.mjs` (admin auth user + sample movements — this part
can't be plain SQL because creating a Supabase Auth user correctly requires
the Admin API, not a hand-written `auth.users` insert; run via `node
scripts/seed-admin.mjs`, idempotent). Balance function verified against hand-
computed expected values for Bar as at 2026-07-20 — see the README/handoff
message for the exact query.

Added `server-only` as a small dependency (guards `lib/supabase/admin.ts`
against ever being imported into a Client Component — build-time failure
instead of a leaked service-role key).

**Login screen redesign + real logo (still phase 1, follow-up).** Rebuilt
`/login` with its own distinct visual treatment per explicit request — see
SPEC.md's "Login route visual treatment" section for the exact colours/radii
and why they must not leak into the rest of the app. Replaced the hand-rolled
placeholder PWA icons with real ones generated from the user-supplied
`public/logo.svg`/`logo.png`: extracted just the mark from the SVG's embedded
raster (see SPEC.md's "Logo asset pipeline"), producing `public/logo-mark.png`
(used in the sidebar — with a CSS `invert` filter, since the mark is solid
black and the sidebar is dark — and on the login page) and regenerated
`public/icons/*` + `app/favicon.ico`. Added `sharp` as a devDependency for
this (image decode/resize/composite — not worth hand-rolling); the pure-PNG-
writer approach from the original phase-1 placeholder icons is gone. Verified
both the login page (desktop 1440×900, mobile 380×800, focus state, no
console errors) and the sidebar (logo renders white on Ink via invert, both
desktop and mobile drawer) with a one-off Playwright screenshot script —
Playwright was installed, used, and then **removed** again since it's not
part of this project's stack, only how this change was verified.

**Login screen "broken" — root cause was the service worker, not the CSS
(still phase 1, follow-up).** User reported the login page rendering totally
unstyled (huge logo, full-width inputs, visible labels) despite the source
matching the previous redesign exactly, and despite a fresh Playwright
context rendering it perfectly. Root cause: `components/RegisterServiceWorker.tsx`
registered `public/sw.js` unconditionally, including in `next dev` — and
`sw.js` caches `style`/`script`/`image`/`font` requests cache-first. In dev,
where assets change on every save and aren't content-hashed the way a
production build's are, that means the browser can get stuck serving whatever
it cached on a session's first load indefinitely, regardless of what the dev
server recompiles afterward — exactly the "looks broken, code looks right"
symptom reported. **Fix**: `RegisterServiceWorker` now only calls `.register()`
when `NODE_ENV === "production"`; in every other environment it actively
unregisters any existing registration and clears all caches instead, so a
browser that already had the old unconditional version installed self-heals
on its next load rather than staying stuck. Confirmed via Playwright: 0 SW
registrations after a fresh dev-mode load, and a simulated pre-existing
registration (1) drops to 0 after one reload with the fixed component.

Separately, verified the diagnostics the user asked for: no `tailwind.config.*`
exists anywhere in the repo (Tailwind v4 is CSS-first — `@import "tailwindcss"`
in `app/globals.css`, no content array to misconfigure), `.gitignore` excludes
nothing under `app/`, and every class used in the login files is a real
Tailwind utility or a valid arbitrary-value class. That pipeline was never the
problem. While rebuilding to the user's exact pixel spec, also caught and
fixed two real (independent) bugs in the previous version: the subtitle used
named scale classes (`text-xl`/`text-2xl`) that resolve through this app's
`@theme` override to the *app-wide* 20/24px scale rather than the 18/22px this
route actually needs, and `leading-tight` (1.25) doesn't equal the requested
`line-height: 1.1`. The rebuilt version uses arbitrary bracket values
everywhere on this route (`text-[22px]`, `leading-[1.1]`, etc.) specifically
to avoid a repeat of that class of mismatch. Verified every requested value
via `getComputedStyle` in Playwright (exact px/color/weight matches at both
1440px and 380px, zero horizontal overflow at 380px) — not just visually.

**Phase 2 — Admin: departments, products, CSV import, users.** Added
`20260721140000_admin_phase2.sql`: no new tables (phase 1's schema already
covered this phase), just a `validate_profile_department` trigger enforcing
"STOREKEEPER must be assigned to the central store" (mirrors the phase-1
`validate_movement` pattern — a plain CHECK can't look up another department's
`is_central_store` flag), plus the two RPC functions described above. Sidebar
gained a new "Administration" group (`lib/nav.ts`) — Departments, Products,
Users, ADMIN-only — and Products moved out of "Stock control" into it.

*Departments* (`/departments`, `/departments/new`, `/departments/[id]`):
list with product/active-user counts, include-inactive toggle, create/edit
form. Reassigning the central store flag shows an inline explanation rather
than a confirm dialog (SPEC.md only asked for an explanation here); deactivate
does require a confirm dialog with live reference counts (products, active
users, movements, count sessions) since SPEC.md asks for that explicitly — the
one place in this phase with a `ConfirmDialog`. Deactivating the department
currently flagged central store is blocked (not in SPEC.md verbatim, but
letting purchases/requisitions lose their destination department seemed worth
guarding against explicitly, matching the phase's "make mistakes visible
before they're saved" brief).

*Products* (`/products`, `/products/new`, `/products/[id]`): server-side
search/filter/pagination (50/page) over the admin client directly in the page
component — chose plain page-based pagination over virtualised scrolling
(SPEC.md offered either); no virtualisation library was already in the
project and 1,000 rows / 50 per page is a non-issue for a normal query.
Duplicate-code rejection looks up the conflicting product first so the error
can name it, rather than parsing a raw unique-constraint error. Bulk "assign
selected to department" lives in the products list's row-selection toolbar.
Product/department assignment (`lib/product-assignments/actions.ts`) is
shared code: the product edit screen ticks departments, the department screen
manages shelf order — same `product_assignments` rows, sliced by a different
foreign key. Shelf-order reordering uses the native HTML5 drag-and-drop API
(desktop only, no new dependency) plus a plain number input that works on any
device — SPEC.md asks for both, and dragging 100 rows on a phone was
explicitly called out as miserable, so touch was never a target for the drag
path.

*CSV import* (`/products/import`, `lib/products/import.ts`): `papaparse`
added as a dependency (RFC4180 edge cases — quoted commas, embedded
newlines — aren't worth hand-rolling, same reasoning as adding `sharp` in
phase 1). Dry run is pure validation, no writes; the commit step calls
`admin_import_products()` via `.rpc()` so the whole import is one transaction.
Only rows that pass validation are written — invalid rows are skipped and
listed with their row number and reason, rather than blocking the entire
file over one bad row. Duplicate codes *within* the file: first occurrence
wins, later ones are flagged as errors. Department names are matched
case-insensitively against departments that already exist; an unrecognised
name is always a row error, never a department created on the fly. CSV export
(`/products/export`, a Route Handler) always leaves `shelf_order` blank on
purpose: a product can sit at a different shelf position in every department
it's assigned to, so one CSV column can't represent all of them, and the
import RPC only overwrites `shelf_order` when a row supplies one — so
export-edit-reimport round-trips without disturbing shelf order. Template
CSV is a static file at `public/templates/product-import-template.csv`.

*Users* (`/users`, `/users/new`, `/users/[id]`): new accounts get a
**temporary password**, generated server-side and shown exactly once in the
UI, rather than an invite email — `supabase/config.toml`'s
`[auth.email.smtp]` block is commented out, so no SMTP provider exists yet in
this project; revisit this decision if/when one is configured. Creating the
auth user and inserting the `profiles` row are two separate calls (Admin API,
then a table insert), so a failed profile insert deletes the just-created auth
user rather than leaving an orphaned login with no profile. Role/department
pairing (ADMIN/AUDITOR: no department; DEPARTMENT_USER: any non-central
department; STOREKEEPER: central store only, fixed in the UI) is validated in
`lib/users/actions.ts` and backed by the new trigger. "Last active admin
cannot be deactivated or demoted" and "an admin cannot change their own role"
are both enforced in `updateUser`/`setUserActive`. Deactivation is enforced by
`getCurrentProfile()` itself: it now signs out and redirects to `/login` with
an error if the signed-in profile's `is_active` is false, which is what
actually cuts off a session created before deactivation (RLS/`is_active`
alone don't stop an already-issued Supabase Auth session from working).

Non-admins hitting any of these routes directly see a dedicated "you don't
have access" screen (`components/AccessDenied.tsx`) instead of a redirect —
see the new Conventions entry above.

Verified end-to-end with a one-off Playwright script (installed, used,
removed — same pattern as phase 1): login, Administration nav placement,
department create + product/shelf-order manager + add-product search,
product search/filter/edit with pre-ticked departments, CSV dry-run preview
(correct create/update counts, correct unknown-department error), CSV commit,
user creation with one-time temp password, and 380px card-reflow layout for
Products/Departments/department-detail all confirmed working; all synthetic
test data (departments/products/users) was deleted afterward.

**Phase 3 — Central store: purchases, requisitions, reversals, business-day
locking.** Added `20260722090000_phase3_movements.sql`: no new tables. New
`movements` columns — `supplier_name`/`invoice_reference` (PURCHASE context),
`is_override`/`override_reason` (insufficient-stock override, flagged for
auditor attention), `reversal_of_movement_id`. Three RPC functions so each
batch/reversal is one transaction: `post_purchase_batch()`,
`post_requisition_batch()` (re-checks every line's availability against
`get_department_balance()` server-side — the client-side check in
`lib/movements/actions.ts` is only there for a fast, friendly error; the RPC
is the actual guarantee against a silent negative balance), and
`post_movement_reversal()`.

**Reversal model** (see SPEC.md for the full writeup): a reversal is an
ordinary movement row with the *same* type/product/from/to as the movement it
reverses — never a flipped direction — tagged `reversal_of_movement_id`. It
deliberately doesn't flip `from_department_id`/`to_department_id`, which would
fight `validate_movement`'s "requisitions only ever run central → non-central"
rule for no benefit. Instead, `get_department_balance()` (redefined in this
migration) nets a reversal's quantity as **negative** in whichever
inbound/outbound branch its original counted in, so it exactly cancels the
original at the original's `business_day` — verified end-to-end with a script
that posted a purchase, a normal requisition, and an over-issued/overridden
requisition, then reversed all three: the central store's Heineken balance
returned to exactly its pre-test value. There is **no** `reversed_by_movement_id`
column — movements are immutable (no UPDATE policy for anyone, still true
after this migration), so the original row is never touched when it's
reversed. Whether a movement has been reversed, and by what, is derived by
looking for a row whose `reversal_of_movement_id` points back at it — the
`movements_detail` view (below) computes this as `reversed_by_movement_id` so
callers never have to. A reversal can't itself be reversed (reverse the
original instead), and a movement already reversed can't be reversed again —
both enforced inside `post_movement_reversal()`, both confirmed by script.

**Business-day locking** is one trigger, `check_business_day_lock()`, on
`movements` — applies to every insert (purchases, requisitions, reversals,
and sales once phase 4 adds that type) rather than being re-implemented per
posting action. Confirmed by script: a requisition against a department with
a `LOCKED` session on or after the chosen `business_day` is rejected naming
the department and the locked date; the identical call one business day later
succeeds.

*Purchases* (`/purchases`): supplier name, optional invoice/delivery-note
reference, business day. Product search is restricted to active products
**assigned to the central store** — not stated verbatim in SPEC.md, but a
direct consequence of the hard "balance queries always go through
`get_department_balance`, never hand-roll a movement sum" rule: that function
only returns rows for assigned products, so an unassigned product would have
no "current quantity" context to show. In practice the central store should
be assigned to everything it can stock, so this is rarely a real restriction.

*Requisitions* (`/requisitions`, replacing the phase-1 placeholder): business
day, destination department (central store excluded from the list), received
by (a required `Select` of active `DEPARTMENT_USER` profiles at the chosen
department — the schema's `received_by uuid references profiles(id)` means
this has to be an actual account, not free text; if a department has no user
yet the form says so and the post button stays disabled). Product search
restricted to products assigned to the destination; searching an unassigned
product shows a plain explanation and a link to that product's assignment
screen instead of a quantity field. An over-issue is blocked by default with
the exact shortfall shown; entering a reason reveals an "Add anyway" path
that posts the line with `is_override = true` and flags it.

*Both entry screens* use a Sales-style staged batch (search → add → repeat →
one post), not the prototype's literal one-line-at-a-time "Record
requisition" button — asked and confirmed: the phase brief explicitly
describes the batch/add/remove/post-once pattern, which is also what makes
"all lines or none" a real transactional guarantee via the RPCs above. Adding
a product already in the batch increases its quantity rather than creating a
duplicate line, so there's never more than one row per product and no
cross-line balance bookkeeping is needed.

*Movements* (`/movements`, new nav item — `lib/nav.ts`, visible to all four
roles): filter by type/department/business-day range/product, search by
code or name, override-only toggle, 50-row server-side pagination, CSV
export of the current filter (Route Handler, capped at 20,000 rows), and a
detail page per movement (`/movements/[id]`) showing the full record plus
either "reverses ↔" or "reversed by ↔" links when applicable. Backed by a
new `movements_detail` view joining products/departments/profiles and
deriving `reversed_by_movement_id` — carries no RLS of its own since, like
every other list in this app, it's only ever queried through the service-role
admin client. STOREKEEPER/DEPARTMENT_USER are scoped to movements touching
their own department (mirrors the existing `movements_select` RLS policy);
ADMIN/AUDITOR see everything. The department filter, the "flagged for
review" override-count stat, and CSV export's row cap are all hidden/absent
for the scoped roles rather than shown-but-empty. Reversal can only be
triggered by ADMIN/STOREKEEPER, and only on a movement that is itself neither
a reversal nor already reversed — the button doesn't render otherwise.

The dashboard's "flagged for review" stat (ADMIN/AUDITOR only) is the one
live figure on that otherwise-still-hardcoded phase-1 dashboard — a deliberate,
narrow exception, confirmed rather than assumed, since SPEC.md explicitly asks
for the auditor to see this count somewhere and the movements list this phase
builds is the only real data this phase produces.

Verified with a one-off Playwright + direct-RPC script (installed, used,
removed): purchase batch posted and central store balance increased by
exactly the batch total; a normal requisition line and an over-issued,
overridden line both posted, with the override visible and filterable on
`/movements`; a movement reversed from its detail page, redirecting to the
new reversal's own detail page; business-day locking blocking a locked-date
post and allowing the identical post one day later; double-reversal and
reverse-a-reversal both rejected with clear messages; 380px layouts on
Purchases/Requisitions/Movements confirmed with no horizontal overflow. All
test movements were **reversed** (never deleted — see the reversal model
above) and the one synthetic test user was deleted, restoring the seed data's
balances to their original values, confirmed by re-reading
`get_department_balance` before and after.

**Phase 4 — Sales entry: searchable batch, zero-sales handling, draft
batches, corrections, sales history.** Added
`20260722150000_phase4_sales.sql`: one new table, `sale_drafts` (department_id,
business_day, created_by, a `lines` jsonb array shaped exactly like the batch
UI's in-memory state, unique on the three key columns) — deliberately not a
`movements`-style immutable row, since a draft has no accounting effect and
must be freely updatable/deletable. One new RPC, `post_sales_batch()`, the
same "one call, one transaction" pattern as phase 3's batch functions: loops
every line, and for a **correction** line (one carrying a
`correction_of_movement_id`) reverses the existing sale first — inline,
same shape as `post_movement_reversal` — then, only if the corrected quantity
is greater than zero, inserts the new `SALE`. A line with no correction
re-checks server-side that nothing's already been posted for that product/
department/business-day (the client-side check at add-to-batch time is just
the friendly early warning, same relationship as the requisition over-issue
check in phase 3). See SPEC.md's new "Zero-sales convention" section for why
a quantity-zero line — explicit or by omission — never becomes a movement
row, and its "Draft batch behaviour" section for the persistence model.

Confirmed before building, since they either touched existing project
decisions or weren't specified in the prototype (SPEC.md's new "Phase 4 scope
decisions" section has the full reasoning): granting STOREKEEPER access to
Sales entry (phase 3's nav table had scoped it to ADMIN/DEPARTMENT_USER
only); a new `/sales/history` route and nav item rather than a tab on
`/sales` or folding into the existing `/movements` list; and making
`post_sales_batch` handle a correction's reversal-and-replace as one atomic
step per line, all inside the same transaction as the rest of the batch,
rather than firing the reversal immediately when "Reverse & correct" is
chosen.

*Sales entry* (`/sales`, replacing the phase-1 placeholder): business day
defaulting to **yesterday** (SPEC.md is explicit that defaulting to today
invites off-by-one phantom variances the next morning), department fixed for
DEPARTMENT_USER and a `Select` of active non-central departments for ADMIN/
STOREKEEPER, product search restricted to the selected department's
assignments (same restricted-search pattern as Purchases/Requisitions —
`get_department_balance` only has context for assigned products). Add-sale
shows opening/received for the business day; quantity accepts zero
(`inputMode="numeric"`, integer, `>= 0`); a product already staged in the
current batch can't be re-added (shown "already in this batch, remove it
below" instead) since — unlike Purchases/Requisitions, where re-searching a
product in the batch increases its quantity — a sale is one closing figure
per product per day, not an additive movement. Picking a product with a
live (non-reversed) sale already posted for that business day surfaces it
immediately with **Skip** / **Reverse & correct**; the latter reveals a
mandatory reason field alongside the quantity input, and the resulting line
is flagged `Correction` in the batch table. Oversell (quantity greater than
opening + received) is blocked with the exact maximum stated, same
override-with-reason-required pattern as the phase-3 requisition over-issue,
flagging the line `Override`. Before posting, a summary line states how many
of the department's assigned products are in the batch versus how many will
be posted as zero sales for the day, with the zero count clickable to expand
the full list of untouched products (code + name) — never a silently
assumed number.

*Draft batches*: persisted via `getSalesDraft`/`saveSalesDraft`/
`clearSalesDraft` in `lib/sales/actions.ts`, saved after every add/remove
once the initial restore attempt for the current (department, business day)
pair has resolved — guarded by a `draftLoaded` flag so the persist effect
never fires with an empty array before the restore fetch completes, which
would otherwise silently wipe a real draft on mount. Restoring shows "An
unposted draft for X on Y was restored below"; "Clear batch" deletes the
draft row outright, not just the in-memory lines; posting clears the draft
as `postSalesBatch`'s last step.

*Sales history* (`/sales/history`): a filtered read of the same
`movements_detail` view phase 3 built (`type = 'SALE'`), not a new view —
business day range, department (ADMIN/AUDITOR/STOREKEEPER only; DEPARTMENT_USER
is scoped to their own department via `from_department_id`, same mechanism as
`/movements`'s existing scoping, since a `SALE` only ever has a `from` side),
product search, 50-row server-side pagination, CSV export (Route Handler,
same 20,000-row cap as `/movements`'s export), override/reversal/reversed
visually distinguished with the same `Tag` variants as `/movements`. AUDITOR
can reach this page and see every department but has no posting action
anywhere in `lib/sales/actions.ts` — auditors record counts, not stock
movements, per SPEC.md's role table.

Verified with a one-off Playwright script (installed, used, removed, same
pattern as prior phases) plus direct RPC/table checks: a batch with a normal
line, an explicit zero line, and the zero-sales summary/expand-list all
behaved correctly; picking an already-posted product surfaced the Skip/
Reverse & correct choice, and a correction posted as one reversal + one new
`SALE` in a single transaction; an oversell was blocked with the stated
maximum and posted successfully once overridden with a reason, flagged
`Override` on `/sales/history`; a draft survived a full page reload once the
department was reselected (draft restore is keyed on department + business
day, neither of which persists across a reload for ADMIN/STOREKEEPER, by
design — reselecting the same pair restores it); 380px and 768px layouts on
both Sales entry and Sales history confirmed with no horizontal overflow,
stacked-card reflow on mobile. All test movements were **reversed** (the
Heineken correction's reversal was itself un-reversible per the phase-3
model, so restoring its exact original figure took one further plain
re-insert of the same quantity — documented inline in the cleanup script,
not a new pattern) and all test drafts deleted, confirmed back to the
pre-test balances via `get_department_balance` before and after.

**Phase 5 — Stock count and variance comparison.** Added
`20260723090000_phase5_counts.sql`: no new tables (`count_sessions`/
`count_lines`/`adjustments` already existed from phase 1), one new column
(`count_sessions.updated_at`, bumped by autosave and by finishing — a
reload-proof "draft saved HH:MM" badge) and three RPCs, each a multi-row
atomic write per the Conventions above:

- `start_or_open_count_session(department_id, as_at_date, counted_by)` —
  creates the session row and snapshots every active assigned product as a
  `count_line` (in one transaction, so a session can never end up with a
  partial product snapshot), or returns the existing session untouched if
  one already exists for that (department, date) pair, per the unique
  constraint. Products assigned after this call never retroactively appear.
- `finish_count_session(session_id, zero_fill_blanks)` — optionally
  zero-fills remaining blanks (re-checked server-side, never trusting that
  the client's blank-list prompt actually happened), then computes and
  freezes `expected_qty` for every line from `get_department_balance`, then
  flips status to `COMPLETED`. `expected_qty = closing_qty` — no branching
  on `is_central_store` needed, since that function's inbound/outbound
  convention already generalizes both department shapes into one closing
  figure (see SPEC.md).
- `record_count_adjustment(count_line_id, new_qty, reason, created_by)` — the
  "correcting a miscount" path: inserts an `adjustments` row and updates
  `count_lines.physical_qty` together (an adjustment recorded with no
  matching change, or vice versa, breaks the "demonstrable, not asserted"
  guarantee this exists for). Blocked once a session is `LOCKED`; blocked
  before a session is `COMPLETED` (nothing to correct yet). `expected_qty` is
  never touched by this function.

Also added a read-model view, `count_sessions_summary` (joins
department/counted-by names, aggregates product/counted/variance counts and
variance value), with `variance_count`/`variance_value` forced to `null`
while a session is `DRAFT` — before `finish_count_session` runs,
`expected_qty` is still every line's `0` placeholder default, so a
"variance" computed against it would be meaningless noise, not a real
figure, even off the counting screen itself.

**Blind counting** (SPEC.md) is enforced structurally, not by convention: the
take-stock screen's server actions
(`getCountLinesForCounting`/`saveCountEntries` in `lib/counts/actions.ts`)
select an explicit column list that omits `expected_qty` entirely — it is
never fetched by that code path, so there's nothing to accidentally render
or leak into the page source, a network response, or client-side state.
`getCompareData` is the *only* function in the codebase that ever selects
`expected_qty`, and it refuses to run until a session is `COMPLETED`/
`LOCKED`. Verified with a temporary Playwright script that captured every
network response body during an active DRAFT count and asserted neither
`expected_qty` nor `expectedQty` ever appeared in any of them.

Three routes, one nav addition (`lib/nav.ts` — new "Sessions" item, ADMIN/
AUDITOR, confirmed before building rather than folding this into the
existing phase-7-reserved `/history` placeholder):

- **Take stock** (`/count` picker → `/count/[id]`): the picker chooses a
  department (every active department, **including the central store** —
  unlike Purchases/Requisitions/Sales, the central store is itself counted,
  per SPEC.md's central-store expected-quantity formula) and an as-at date
  (defaulting to yesterday, `lib/dates.ts`'s shared `yesterdayIso()`, now
  also used by Sales entry), then calls `start_or_open_count_session` and
  routes into the session — to `/count/[id]` if `DRAFT`, straight to
  `/compare/[id]` if already finished. `/count/[id]` is a phone-first,
  shelf-ordered list (`CountRow` — 48px `inputmode="numeric"` inputs, filled
  vs. empty visually distinct, blank strictly `null` not `0`) with a search
  box, a live "N of M counted" progress bar, and debounced autosave
  (`useLineEntries` hook, shared with Ledger record below) that tracks only
  the products dirtied since the last successful save, so a slow response
  never drops a keystroke and a save-in-flight never blocks further typing.
  Finishing checks for blanks client-side first (the same data already held
  for autosave) and, if any remain, opens a dialog listing them with a
  choice — go back and count them, or record them all as zero — never
  assuming either way; the server-side RPC re-checks regardless.
- **Ledger record**: built as a second tab on the same take-stock screen
  (confirmed before building, rather than a link off the Compare screen),
  gated disabled until the session is `COMPLETED` and read-only once
  `LOCKED`. Same shelf-ordered list and input pattern, recording
  `ledger_qty` instead of `physical_qty` via the same autosave hook. Both
  tabs stay mounted once visited (hidden via CSS, not unmounted) specifically
  so switching tabs never discards an in-progress edit or forces a re-fetch
  that could show a stale figure.
- **Compare stock** (`/compare` landing → `/compare/[id]`): the landing page
  lists sessions with status `COMPLETED`/`LOCKED` (query on
  `count_sessions_summary`); a `DRAFT` session visited directly redirects to
  `/count/[id]` instead, since there's nothing to compare yet. The variance
  table hides fully-tallying rows by default (toggle to show all), sortable
  by shelf order/value/quantity, and computes two **independent** flags per
  line rather than one collapsed "variance" concept, per SPEC.md's
  three-figure case: a primary flag (`short`/`excess`/none) from counted vs.
  expected, and a separate `bookDiffers` flag whenever a recorded ledger
  figure disagrees with expected — shown *alongside* a primary flag on the
  rarer three-way mismatch, not merged into it. Correcting a count from this
  screen (`correctCountEntry` → `record_count_adjustment`) recalculates the
  variance immediately client-side and never touches the frozen
  `expected_qty`. CSV export (`/compare/[id]/export`, same Route Handler
  pattern as every other export in the app) respects the same show-all
  toggle via a query param.
- **Sessions** (`/sessions`, new nav item): the full filterable index
  (department, as-at date range, status) over `count_sessions_summary` that
  phase 5's brief calls for — confirmed before building as its own new route
  rather than pulled forward into the existing `/history` placeholder, which
  stays reserved for phase 7's richer reports/exports. Each row's date links
  to `/count/[id]` (`DRAFT`) or `/compare/[id]` (otherwise).

**Frozen expected** (SPEC.md): `expected_qty` is written exactly once, inside
`finish_count_session`, and nothing else in the codebase ever updates it —
verified end-to-end with a script that posted a new requisition on a count's
already-counted business day *after* finishing, confirmed
`get_department_balance` recomputed to reflect it (a real, live change), and
confirmed both the session's stored `expected_qty` and the Compare screen
(after a reload) still showed the old, frozen figure.

No virtualisation library was added for the 150-item count list (a
phase-2-style decision, confirmed by measurement rather than assumed): each
`CountRow` is `React.memo`'d and receives only primitive props plus one
`onChange` reference that never changes (`useCallback` with an empty
dependency array, functional `setState` inside), so a keystroke on one row
only re-renders that row regardless of list length.

Verified with two temporary Playwright scripts (installed, used, removed,
same pattern as prior phases) against the seeded Bar and Kitchen departments,
plus direct RPC/table checks: blind counting (no `expected_qty` in any
network response during an active count); autosave surviving a full page
reload; the blank-entries dialog appearing and correctly blocking finish on
Cancel, then zero-filling and finishing on confirm; a deliberate one-bottle
undercount showing a `Short` tag and a deliberate ledger mismatch showing a
`Book differs` tag on the Compare screen; the frozen-expected guarantee
above; a correction writing an `adjustments` row with the right previous/new
quantities and reason while leaving `expected_qty` untouched; and the new
session appearing correctly in `/sessions`. All test movements were
**reversed** and all test count sessions **deleted outright** (unlike
movements, count sessions carry no immutability requirement, so hard-deleting
throwaway test sessions was the correct cleanup rather than leaving audit
clutter in a real department's session history), confirmed back to
pre-test balances via `get_department_balance` before and after.

**Phase 6 — Reconciliation, reason codes and session locking.** Added
`20260723150000_phase6_reconcile.sql`. The phase-1 `reason_code` enum is
retired: "add a code, retire a code, never delete a used code" (SPEC.md)
can't be built on a Postgres enum — values can be added but never removed,
and there's no per-value active flag — so it's replaced by a managed lookup
table, `reason_codes` (code, label, `applies_to` — `VARIANCE`/`BOOK_DIFF`/
`BOTH` — `requires_note`, `is_active`), seeded with the eight codes SPEC.md
lists. `count_lines.reason_code` becomes `reason_code_id` (FK), plus a fully
parallel set of columns — `book_diff_reason_code_id`/`book_diff_note` — for
the **independent** "book differs" case: a line can need both a physical-
variance reason and a book-difference reason at once (the three-way-mismatch
case from phase 5), and they're never conflated. `reason_set_by`/
`reason_set_at` (and the book-diff equivalents) exist purely so the audit
trail below can show "reason attached, by whom, when" as a real event rather
than inferring it from nothing — count_lines had no such timestamp before.
`count_sessions` gains `finished_at`/`finished_by` (same reasoning —
`updated_at` is bumped by autosave too, so it can't stand in for "finished")
and `locked_by` (`locked_at` already existed from phase 1).

**Locking preconditions**, re-validated entirely inside `lock_count_session()`
— never trusting that the client's own progress check actually ran (CLAUDE.md's
quality bar): every count line whose `variance <> 0` needs a `reason_code_id`,
and every line whose `ledger_qty` disagrees with `expected_qty` needs a
`book_diff_reason_code_id` — both independently — and if the chosen code has
`requires_note` (true only for `OTHER`, seeded that way, but any future
admin-added code can opt in), a blank note fails the same check. `select ...
for update` takes a row lock on the session for the transaction's duration,
so two concurrent lock attempts on the same session serialise instead of
double-locking — confirmed by script (second call sees `status = 'LOCKED'`
and is rejected cleanly, not racily).

**Freezing on lock** is enforced at the trigger level, not just by the app
never calling update: `count_lines_lock_guard` (before update on
`count_lines`) raises if the parent session's status is `LOCKED`, so figures,
reasons and notes are all frozen the instant a session locks, regardless of
what calls the table afterwards — same reasoning as phase 3's
`check_business_day_lock`. Business-day locking itself needed **no new
code** this phase: that trigger already fires on every `movements` insert
whenever a `LOCKED` session's `as_at_date` covers the movement's
`business_day`, so the moment `lock_count_session` flips a session to
`LOCKED`, phase 3's existing enforcement applies to it automatically —
confirmed by script (a `SALE` insert dated on the locked day is rejected with
the same message phase 3 introduced).

**Post-lock adjustments** are genuinely append-only, not "an update that's
labelled a correction": `record_post_lock_adjustment()` only ever inserts
into `adjustments` — it never writes to `count_lines` (which the lock guard
trigger would reject anyway, defence in depth). `previous_qty` on a new
adjustment is the most recent *effective* figure — the certified
`physical_qty` if this is the line's first adjustment since locking,
otherwise the prior adjustment's own `new_qty` — so a chain of adjustments
reads as one coherent chronological ledger sitting *alongside* the untouched
original, never replacing it. Confirmed by script: two successive post-lock
adjustments on the same line chain `5 → 6` then `6 → 7`, and `count_lines
.physical_qty` reads `5` throughout, before and after both.

**Access** (SPEC.md): `count_lines_select` RLS is tightened from phase 1's
"admin/auditor see everything, everyone else sees their own department's
rows" down to admin/auditor only — DEPARTMENT_USER/STOREKEEPER may not see
reconciliation, reasons or variance values *at all*, not even as a
defence-in-depth RLS branch nobody's UI actually exercises. `count_sessions`
keeps its phase-1 "own department" branch (session existence/status alone
isn't the sensitive part). Reason-code add/retire is ADMIN-only
(`lib/reason-codes/actions.ts`); reconcile/lock/post-lock-adjustment is
ADMIN/AUDITOR (`lib/reconcile/actions.ts`), both via `requireRole` in every
server action, never inferred from a hidden button.

*Reason codes admin*: folded into the existing Products page
(`/products/reason-codes`, linked from its toolbar) rather than a new
top-level nav item — confirmed before building. Retiring sets `is_active =
false`; there's no delete action anywhere in the codebase for this table, so
"never delete a used code" holds by construction, not by a runtime check.

*Reconcile screen* (`/reconcile` landing → `/reconcile/[id]`, mirroring the
Compare/Sessions landing-then-detail pattern): lists every non-tallying line
(physical variance or book-differs, independently) with single-select reason
chips (44px minimum touch target — `components/ui/Chip.tsx`, a new component
since the prototype's own chip is a ~30px pill) and an optional note beneath,
a live "N of M reconciled" progress count, and a persistent "what locking
does" side card matching the prototype's copy. Book-differs lines are
visually and structurally separate from physical-variance lines on the same
row — their own heading ("a posting discrepancy, not a physical loss"), their
own narrower chip set (`applies_to` excludes `BREAKAGE`/`SPILLAGE`/
`UNRECORDED_SALE`/`EXPIRED_DAMAGED`, which make no sense as a bookkeeping
explanation), their own note field. Correcting a miscount reuses phase 5's
`correctCountEntry`/`record_count_adjustment` unchanged (a pre-lock line that
now tallies drops out of the list, per SPEC.md); once `LOCKED`, the same
button is replaced by "Raise adjustment", and each line shows its certified
figure plus every adjustment since, in order. The lock button is disabled
client-side whenever any line is unreasoned, with the outstanding products
named inline — the server-side re-validation is the actual guarantee, this
is just the friendly early warning. Locking pops a `ConfirmDialog` stating
the three consequences from SPEC.md verbatim (permanent, business-day lock,
adjustments append) before calling `lockCountSession`.

*Audit trail*: a second tab on the same `/reconcile/[id]` screen (folded in
rather than a new route, same reasoning as phase 5's ledger-record tab) —
`getSessionAuditTrail()` synthesizes one chronological event list from
`count_sessions` (created/finished/locked), each `count_lines` reason
attachment, and every `adjustments` row (tagged pre-lock vs. post-lock by
comparing its timestamp to `locked_at`, since there's no separate column for
that distinction — see the append-only model above). Session/reason-attach/
lock mutations call `router.refresh()` after their local state update so this
tab's otherwise-static server-fetched prop picks up the new event without a
manual reload; `lines`/`status`/etc. stay on locally-tracked `useState` and
are unaffected by the refresh (a client component's state isn't reset by a
parent server re-render with new props) — caught by the first UI verification
pass, where the audit tab showed a stale pre-lock snapshot until this was
added.

*Reporting* (folded into `/reconcile` rather than new top-level nav items,
confirmed before building): `/reconcile/reports` (variance-by-reason and
book-diff-by-reason, both filterable by department/date-range, both
CSV-exportable) and `/reconcile/investigation` (every line anywhere still
carrying the `UNDER_INVESTIGATION` code, locked or not, department-
filterable, CSV-exportable). Both are plain aggregation queries in
`lib/reconcile/actions.ts`, not new database views — single-consumer, no
other screen needs them, matching the phase-2/5 precedent of not reaching for
a new abstraction without a second caller. The variance-by-reason report
sums signed variance/value per code (so a net loss reads as negative,
matching the sign convention already used on Compare/Sessions); book-diff
rows report a line count and quantity only, value left as `null`/"—" — the
same "no fabricated currency figure for a posting discrepancy" rule phase 5
established for the Compare screen's own Book differs case.

Verified with a direct RPC/table script (installed nothing — plain
`@supabase/supabase-js` already a dependency — run, then its test session/
lines/adjustments deleted): lock blocked while unreasoned, succeeds once
reasoned, double-lock rejected, a direct `count_lines` update rejected once
locked, a `SALE` on the locked business day rejected, a post-lock adjustment
chain (`5→6→7`) recorded while `physical_qty` stayed `5` throughout. Plus a
temporary Playwright script (installed, used, removed, same pattern as prior
phases) against the dev server: reason-codes admin page lists the 8 seeded
codes; the Reconcile screen's lock button disables/enables correctly, the
lock confirm dialog states its consequences, a post-lock adjustment renders
alongside the untouched certified figure, the audit trail lists every event
in order, both report pages render, and 380px shows zero horizontal overflow.

**Dashboard wired to live data (follow-up, no phase number).** The phase-1
dashboard (`app/(app)/page.tsx`) was, by design at the time (see its own
now-removed header comment), a verbatim reproduction of
`design/ui-draft.html`'s sample figures — Heineken/Chivas/Bar/Kitchen numbers,
a hardcoded "Tuesday, 21 July 2026" subtitle, a non-functional "Start count"
button — deferred to phases 5-7 per the phase-1 scope decision. With phases
5/6 now built and real accounts/departments going in, every one of those was
replaced with a live query in a new `lib/dashboard/actions.ts`
(`getDashboardData()`): the five header stats, the per-department "Today's
counts" table, the "Stock ledger" summary (`get_department_balance` summed
per active department for the business day — the same function every other
balance figure in the app goes through), "Repeat variances" (products/
departments with more than one variance in the last 30 days of finished
sessions — a single occurrence isn't a "repeat"), and "Movements today" (the
`movements_detail` view, most recent 8). Blind counting's structural
guarantee extends here too: for a `DRAFT` session the dashboard's own query
selects `physical_qty` only and never touches `expected_qty`, matching
`lib/counts/actions.ts`'s existing convention — a session mid-count shows
counted-so-far but "—" for variance/value until it's finished. Empty
tables/lists render a proper `EmptyState` ("No departments yet", "No repeat
variances", "No movements yet") rather than a blank gap; the per-department
table always renders one row per active department regardless (with "—" for
whatever hasn't happened yet), which is what makes an empty database look
intentionally clean rather than broken. `lib/dates.ts` gained
`formatLongDate`/`formatWeekdayDate`/`todayIso` for the header's two dates
(today vs. the business day being reported as-at).

A repo-wide grep for the same class of problem (prototype names, ₦ amounts,
"Musa I."/"Grace O." etc.) turned up nothing else — every other screen
already queries live data; `/ledger` and `/history` are still honest
`PlaceholderNotice` phase-7 placeholders, not fake data.

Separately: the sidebar's name/role/department (`components/app-shell/
Sidebar.tsx`) was already reading live from the signed-in profile — it was
never hardcoded. The "Daniel A." previously seen was the seed script's own
`full_name` value for the admin account, correctly rendered; fixing it was a
data change (`profiles.full_name`), not a code change.

Verified with a temporary Playwright script (installed, used, removed, same
pattern as every prior phase): logged in as both real accounts against the
now-populated-with-real-departments, zero-products/zero-movements database
and asserted none of ~10 known prototype strings/figures appear anywhere on
the dashboard, every list/table shows its correct empty state or real
(zero) figures, the sidebar shows "Franklyn Raymond" for both accounts, and
380px renders with no horizontal overflow.

**Opening balances (brought forward from the phase 8 plan, no phase
number).** Two migrations — `20260724090000_opening_balance_enum.sql` (just
`alter type movement_type add value 'OPENING'`, its own migration since
Postgres forbids using a freshly-added enum value inside the transaction
that added it) and `20260724090100_opening_balances.sql` (everything else).

**Decision** (documented in SPEC.md): opening stock is a distinct movement
type, `OPENING`, not a flagged `PURCHASE` or a side column. Reusing
`PURCHASE` would be wrong twice over — `validate_movement` restricts it to
the central store, and a real purchase has a supplier, which an opening
snapshot doesn't have. `OPENING` is one-sided like `PURCHASE`
(`from_department_id` null, `to_department_id` = the department) but,
unlike `PURCHASE`, valid for **any** department including the central
store — `validate_movement` has no restriction for it at all. This keeps
opening stock identifiable/reportable on its own terms (filterable on
`/movements`, its own row in every CSV export) while reusing every bit of
existing movement machinery — immutability, reversal, business-day locking
— for free.

**Balance function.** `get_department_balance()` folds `OPENING` movements
into `opening_qty` for every date **on or after** their own `business_day`
(`<=`), never into `received_qty` — every other inbound type keeps the
existing rule (strictly-earlier dates count toward opening, the exact day
counts toward received). This is what makes "opening and closing both read
exactly what I entered, as at the date I chose" literally true on the
opening date itself: without the `<=` split, an opening balance dated today
would show as a receipt today and 0 opening. A reversal of an `OPENING`
movement shares its type, so it automatically gets the same treatment and
nets out correctly for every date at/after the reversal's own business day.
Verified with a throwaway RPC script before building any UI: opening_qty
and closing_qty both read exactly the entered figure on the opening date,
0 before it, carried forward correctly after it, and the same mechanism
worked identically for the central store (no branching needed — the
function's existing to/from-department-id convention already generalizes
it, exactly as SPEC.md's core accounting rule promises).

**Duplicates.** At most one *live* `OPENING` movement per (department,
product) at a time — "live" meaning neither itself a reversal nor yet
reversed. Replacing one reuses `post_movement_reversal()` (already generic
across every movement type) to cancel the old entry, then inserts the new
one, both in the same `post_opening_balances()` transaction — never two
live entries stacked. A quantity of 0 follows phase 4's zero-sales
convention exactly: `movements.quantity` can't store a 0 row anyway, so no
movement is written for it; a replace-with-0 reverses the old entry and
writes no replacement, leaving the product reading 0 — indistinguishable
afterwards from "never set," an accepted consequence, same as zero-sales.

**Two entry points**, both admin-only, both funnelling into
`post_opening_balances()` for the one-transaction guarantee:

- **On-screen form** (`/opening-balances`): pick a department (every active
  one, including the central store — same reasoning as phase 5's Take
  Stock picker), pick an as-at date, then a shelf-ordered product list
  (`OpeningBalanceRow` — a close cousin of phase 5's `CountRow`) prefilled
  with each product's current live opening quantity. A stat tile shows how
  many products still have none. Only *changed* rows are submitted — a
  save that re-submits an unchanged prefilled value is correctly treated
  as a no-op, not a replace. If any changed row has an existing value, a
  single `ConfirmDialog` names the count before saving ("make me choose:
  skip or replace" is satisfied by the prefill itself: leaving a value
  untouched **is** skip, changing it **is** replace — no per-row prompt
  needed for a form the admin can see in full before submitting).
- **CSV import** (`/opening-balances/import`, format `department, code,
  name, opening_qty, as_at_date`): same dry-run-then-confirm shape as
  phase 2's product importer. Validates department exists, product exists
  and is assigned to that department (unassigned is a row error naming the
  fix, same as CLAUDE.md's existing "restricted search" reasoning), a
  non-negative integer quantity, a valid date, and — a friendlier
  preview-time echo of what `check_business_day_lock` would reject anyway
  — that the department has no `LOCKED` session covering that date.
  Duplicate department+code pairs *within* the file are rejected (first
  wins), matching the product importer's convention. Rows whose
  department+product already has a live opening balance are flagged
  "already set"; whether to replace them is one checkbox for the whole
  file (impractical to prompt per-row on a file that can carry hundreds of
  rows), not a per-row choice — confirmed as the pragmatic reading of
  "make me choose" for a bulk path. Template at
  `public/templates/opening-balance-import-template.csv`; export
  (`/opening-balances/export`) lists every current live opening balance.

**Movements UI**: `/movements`' type filter, list, CSV export, and detail
page all gained "Opening balance" alongside Purchase/Requisition/Sale — no
export-route changes needed (the CSV `type` column is already the raw enum
value), just label maps. Reversing an `OPENING` entry from a movement's
detail page is restricted to ADMIN (STOREKEEPER can still reverse
PURCHASE/REQUISITION there, unchanged) — consistent with opening balances
being an admin-only concern everywhere else. The dashboard's "Movements
today" feed and its live Stock ledger summary (both built the session
before this one) needed one label/branch each and otherwise picked up
`OPENING` automatically, since both already go through
`get_department_balance`/`movements_detail`.

Verified end-to-end: a throwaway RPC script (create → check on/before/after
the opening date → replace → replace-with-zero → confirm exactly one live
row throughout), then a temporary Playwright script (installed, used,
removed) against VIP Bar with real data — entered two products' opening
balances via the actual form, confirmed `get_department_balance` reads
back exactly what was entered as both opening and closing on that date, an
untouched product still reads exactly 0, the movements are identifiable as
`OPENING` and one-sided, "Opening balance" appears as a real filter option
on `/movements`, the import wizard describes its CSV columns correctly,
and 380px renders with no horizontal overflow. All test movements were
**reversed**, never deleted (the one exception: the very first throwaway
check, on a fabricated 2026-01-01 date no real session will ever touch,
was hard-deleted rather than reversed, since reversing would have left six
permanent noise rows for a date that was never real business activity in
the first place — every subsequent check, including the VIP Bar one, was
reversed per the established convention).

Note: SPEC.md's phase-8 plan mentioned a full "Stock ledger" screen
(per-product opening/received/issued/closing with search/pagination/CSV
export) as part of phase 7, still unbuilt (`/ledger` is still an honest
`PlaceholderNotice`). This work verified the underlying figures directly
(`get_department_balance`) and via the dashboard's live per-department
ledger summary rather than that not-yet-built screen — building the full
`/ledger` screen itself was out of scope for "bring the opening-balance
piece forward" and wasn't attempted.

**Search performance (follow-up, no phase number).** Purchases/
Requisitions/Sales product search felt slow; diagnosed against the real
catalogue (304 products) before changing anything, per measurement rather
than assumption:

- `EXPLAIN ANALYZE` on the `ilike '%term%'` search: `Seq Scan … Execution
  Time: 0.818 ms`. Not today's bottleneck — 304 rows is nothing for
  Postgres — but a leading-wildcard `ilike` can never use a plain btree
  index, so this will start mattering as the catalogue grows toward
  SPEC.md's ~1,000-product target. Added a `pg_trgm` GIN index on both
  `products.code` and `products.name` anyway (cheap, correctness-neutral
  insurance), in `20260724100000_search_performance.sql`.
- No debounce anywhere — `onChange` called the server action directly on
  every keystroke (a `searchToken` ref guarded against a stale response
  clobbering a newer one, but never stopped the requests firing). New
  `lib/useDebouncedSearch.ts` (shared by all three forms — genuinely
  reduces duplication across three near-identical implementations, not a
  premature abstraction) waits 250ms after the last keystroke, shows a
  "Searching…" indicator while in flight, and still carries the
  stale-response guard internally.
- The real measured cost per search call: 3 **sequential** round trips
  (product search → assignment/department lookup → `get_department_balance`
  for the **whole department**, not just the matches) averaging ~1.3s
  total (5 runs: 2619/1313/789/1406/811ms) over the connection to the
  Supabase project. `get_department_balance` gained an optional
  `p_product_ids uuid[]` parameter (default `null` — every existing caller
  elsewhere in the app is unaffected) so search can ask for balances on
  just the ~20 matched products instead of every product the department
  stocks; the independent round trips (central-store lookup, product
  search, assignment check, balance call, live-sale lookup — whichever
  apply per screen) now run via `Promise.all` instead of one after another.
  Re-measured after: same chain averaging ~600-700ms, roughly half — the
  remainder is network round-trip time to the database, which parallelising
  two stages instead of three or four is the correct lever for, not a code
  problem to eliminate further.

Verified: a throwaway script confirmed `get_department_balance`'s filtered
and unfiltered results are identical for the same products, and that the
plain 2-argument call every other caller uses (`finish_count_session`,
`post_requisition_batch`, the dashboard, etc.) still works unchanged. A
temporary Playwright script (installed, used, removed) drove all three
real forms and counted actual network requests while typing: 3 keystrokes
(faster than the 250ms debounce) produced exactly 1 search request on each
of Purchases, Requisitions and Sales — not 3 — and Requisitions' assigned/
not-assigned department-scoping still rendered correctly in the results.

**Phase 7 — Reporting and reading layer.** No new tables, views or RPC
functions — every report reads straight from `get_department_balance` and
direct `movements`/`count_lines`/`adjustments` queries in application code,
the same "no new stored totals" principle SPEC.md asks for and the same
single-consumer-aggregation-in-app-code precedent phase 6's reports already
set. One migration, `20260724110000_phase7_reporting_indexes.sql` — indexes
only, no schema change (see "Indexes" below).

**PDF export** (confirmed before building — new dependency): `@react-pdf
/renderer`, chosen over `pdfkit` (lower-level, manual layout) and a
Puppeteer/real-HTML approach (pixel-perfect but needs a headless-Chromium
binary, a much heavier Vercel-serverless commitment than this app's existing
small dependencies). `lib/pdf/ReportDocument.tsx` is the one shared shell
every export route builds on — header (hotel name, report title, department/
date scope line, "Generated ‹date› by ‹name›"), a generic `PdfTable`
(flexbox-row columns since react-pdf has no HTML `<table>`, hairline row
borders and n50 header background mirroring the web app's own table
styling), and a footer with page numbers. `lib/pdf/theme.ts` re-declares the
Ink/Teal/neutral/semantic palette for react-pdf's separate StyleSheet system
and holds the currency/sign formatting helpers.

**Font**: `lib/pdf/fonts/DejaVuSans.ttf` (Bitstream Vera license, redistributable
— `DejaVuSans-LICENSE.txt` alongside it), not Inter or Noto Sans. Checked
with `fontkit` before deciding: Google Fonts' per-subset static files (what
Fontsource/`fonts.gstatic.com` actually serve) are not cumulative — the
"latin" subset has ASCII and the minus/dash characters `formatNaira`'s sign
logic uses but not the Naira sign (U+20A6); the "latin-ext" subset has the
Naira sign but not ASCII or those dashes at all. No single Google-Fonts
subset file covers everything these reports print. DejaVu Sans is one
757KB file confirmed (via the same `fontkit.hasGlyphForCodePoint` check) to
carry every glyph needed — ASCII, ₦, and the em-dash/minus-sign punctuation
the rest of the app already uses — so PDF exports use the exact same
characters as the web UI (`formatNairaPdf`/`signedNairaPdf`/`signedQtyPdf`
in `lib/pdf/theme.ts` mirror `lib/format.ts` and each page's own `sign`
helper, not ASCII substitutes). Registered once via `Font.register` reading
the file from `process.cwd()` at module load. One simplification: react-pdf
has no built-in "repeat this header row after a page break" for flexbox
tables (unlike HTML `<thead>`), so a table spanning several printed pages
shows its header once, at the top — acceptable for reports of this size
(SPEC.md's own ~1,000-product / ~8-department scale), not attempted further.

**Sidebar hotel name fix** (confirmed before building, unrelated one-line
drive-by): `components/app-shell/Sidebar.tsx` still read "Grand Hotel" —
copied verbatim from `design/ui-draft.html`'s own prototype text back in
phase 1, and never caught by the "Dashboard wired to live data" follow-up's
grep sweep (which only checked for known sample *figures*, not this string).
The real name, confirmed via the login page's already-approved "Stock
Database for De-Moon Hotel" subtitle, is De-Moon Hotel — the sidebar now
reads that, and it's what every PDF header prints too.

*Stock ledger* (`/ledger`, `lib/ledger/actions.ts` — replacing the phase-1
placeholder): department + as-at-date picker (defaulting to today), a
product table straight from `get_department_balance`, a totals row (closing
value only, per SPEC.md's literal ask — summing quantity across unrelated
SKUs the way the dashboard's per-department value totals do would be
meaningless here), search and a "with movement only" filter (both applied
in application code after one balance call — a department stocks at most
~150 products, SPEC.md's own scale target, so this is not a pagination
problem the way Products' 1,000-row catalogue was in phase 2). Column labels
swap on `department.isCentralStore` exactly as SPEC.md specifies (Opening/
Received/Sales/Closing vs. Opening/Purchases/Requisitions out/Closing) —
confirmed against real data both ways (a temporary product assignment was
added to the real central store, which currently stocks nothing, to exercise
the swap, then removed — see "Verified" below). `STOREKEEPER`/
`DEPARTMENT_USER` are locked to their own department (`lib/nav.ts`'s Stock
ledger entry already lists all four roles from phase 3 — this phase just
had to honour that existing scoping, not decide it fresh) via
`assertDepartmentAccess`, mirroring `/movements`' existing pattern; no
picker renders for them since there is nothing to pick.

Clicking a product row opens `/ledger/[productId]` — the "show me why"
view: every movement (`to`/`from` = this department, this product,
`business_day` ≤ the as-at date) that fed into the figures on the list
screen, which is exactly the same predicate `get_department_balance` itself
sums, so the two can never disagree. SPEC.md's brief also lists "adjustment"
among what produced the closing number — deliberately not included here:
an `adjustments` row (phase 5/6, correcting a *physical count*) never
touches `movements`, and the core accounting rule (SPEC.md) is that closing
is a pure movements sum, so an adjustment plays no part in this particular
figure. CSV and PDF export both reflect the current filters exactly.

*Dashboard* (`app/(app)/page.tsx`, `lib/dashboard/actions.ts`): gained the
department filter the prototype's own header select always had (previously
decorative) — `getDashboardData(departmentId?)` now scopes the per-department
table, the stock-ledger summary/totals, repeat variances, and the movements-
today feed all to one department when chosen, and the "awaiting
reconciliation" stat's count query gains the same scope. The stock-ledger
summary's "Open" link now carries `?department=` through to `/ledger`.

*Count history* (`/history` — replacing the phase-1 placeholder, kept as its
own route rather than merged with `/sessions`, per the phase-5 decision that
reserved this route for exactly this): `listCountSessions` (`lib/counts
/actions.ts`) gained an optional `productSearch` filter — resolved to a
session-id allowlist in application code (matching products, then the
`count_lines` rows naming them, same shape as every other report this phase
built), since `count_sessions_summary` is session-level and has no product
column to filter on. Confirmed before building: a session's read-only detail
view reuses `/reconcile/[id]` directly rather than a new zero-actions page —
same role gate, same data (variances, reasons, audit trail), and that
screen is already effectively locked-down once a session is `LOCKED`
("Raise adjustment" is a legitimate appended correction, not an edit to
history). CSV and PDF export both reflect the filtered list; `/reconcile
/[id]` itself gained an "Export PDF" button (`/reconcile/[id]/export-pdf`)
producing the single-session detail PDF (variance lines + full audit trail)
SPEC.md's History section separately asks for.

*Reports hub* (confirmed before building: expand `/reconcile/reports`
rather than add new sidebar items or fold into `/history` — continues phase
6's own precedent of keeping report *pages* off the sidebar): a new
`ReportsTabs` local-nav component now sits above all four report screens —
the existing Variance-by-reason report (which also gained a PDF export
alongside its CSV one) and Under-investigation list, plus two new pages:

- **Repeat variances** (`/reconcile/reports/repeat-variances`,
  `getRepeatVarianceReport` in `lib/reconcile/actions.ts`) — the dashboard's
  own repeat-variances teaser widened into a full, filterable, sortable
  report (department, date range, sort by frequency or value), no top-10
  cap. Clicking a product opens `/reconcile/reports/repeat-variances
  /[productId]` (`getRepeatVarianceProductHistory`), a session-by-session
  variance history for that one product/department pair.
- **Period summary** (`/reconcile/reports/period-summary`,
  `getPeriodSummary`) — one department, one date range: opening/closing
  value from `get_department_balance` at the range's two boundary dates,
  total received/issued value from a direct `movements` sum over every day
  in between (mirroring `get_department_balance`'s own inbound/outbound and
  reversal-sign conventions — `OPENING` movements never count as "received,"
  matching the balance function's own rule), and variance value/breakdown by
  reason (the existing `getVarianceByReasonReport`, called with the same
  filters — no duplicate aggregation). PDF export only (SPEC.md calls this
  "a concise one-page view suitable to hand to management, exportable to
  PDF" — no CSV asked for or added).

**Indexes** (`20260724110000_phase7_reporting_indexes.sql`): several new
reads (`getPeriodSummary`'s movements sum, `getLedgerProductHistory`'s
drill-down) filter `movements` by one department column *and* a
`business_day` range together — a shape phase 3's `/movements` filter also
has, just never indexed for. Measured first, per CLAUDE.md's quality bar:
real production data today is 12 movements total, so `EXPLAIN` correctly
picks a Seq Scan regardless of what's indexed — there is nothing to measure
a real win against yet. Added anyway, sized for SPEC.md's target scale
(~1,000 products / ~8 departments / months of movements), same reasoning as
the `pg_trgm` index added pre-emptively in `20260724100000_search
_performance.sql`. `movements_from_department_id_idx`/`movements_to
_department_id_idx` (single-column, phase 1) are replaced rather than
supplemented — a composite `(department_id, business_day)` index serves
every equality-only lookup the old single-column index served (leftmost-
prefix) plus the new department+range shape, so keeping both would only add
write-time index-maintenance cost for no read benefit.

**Access**: every report route/action requires `ADMIN`/`AUDITOR` via
`requireRole` (`getPeriodSummary`, `getRepeatVarianceReport`,
`getRepeatVarianceProductHistory`, `listCountSessions`'s product-search
addition, all four export routes) — `DEPARTMENT_USER`/`STOREKEEPER` reach
none of it, exactly SPEC.md's access table. Stock ledger and Movements stay
open to all four roles, unchanged from their phase-3 scoping (`lib/nav.ts`
already listed both that way; this phase didn't touch that decision, only
built the ledger screen that decision was made for).

Verified with a temporary Playwright script (installed, used, removed, same
pattern as every prior phase) against real production data, signed in as a
throwaway test-admin account created via the Admin API and deleted
afterward (the real admin account's password is unknown to this session, by
design — never guessed at or reset): the dashboard's department filter
updates every scoped section; the ledger's central-store label swap
confirmed by temporarily assigning one product to the real central store
(which currently stocks nothing) and reading the table headers both ways,
then removing the assignment; the product drill-down page, all CSV exports,
and every PDF export (ledger, history, reconcile session detail, variance-
by-reason, repeat variances, period summary) returned `200` with the
correct content type, and every PDF buffer's first bytes were `%PDF-`;
the reports hub's four tabs all render and link correctly; 380/768/1440px
showed no horizontal overflow on any of the new screens. One test-script
artifact worth recording: iterating a native `<select>` through several
`selectOption()` calls in the same test run didn't reliably trigger the
client-side navigation Playwright's `waitForLoadState("networkidle")` was
waiting on, made the ledger's label-swap look broken on the first pass —
resolved by verifying the same URLs via direct `page.goto()` instead, which
confirmed the server-side logic was correct all along and the flakiness was
in the test's interaction with the select, not the app.

**Real staff accounts + forced first-login password change (follow-up, no
phase number).** Seven real accounts (six `DEPARTMENT_USER` across VIP Bar/
Mini-Mart/Roof-Top Bar, one `STOREKEEPER` at the central store) were created
via the Admin API, each with its own name-as-temp-password — the same
one-time-temp-password model the Users admin screen already used (phase 2),
just with an operator-chosen password instead of a random one, since these
are being handed to people directly rather than shown once in a UI. Created
by a throwaway, uncommitted script (`scripts/_create-staff-accounts.mjs`,
deleted immediately after running) rather than a permanent seed script —
this is a one-off operator action on real production data, not something a
fresh environment should replay, and the temp passwords are plain text that
must never enter git history.

**No first-login password-change flow existed before this** — a temp
password (whether admin-generated or, here, an operator-chosen name) was
usable indefinitely. Added `profiles.must_change_password` (new column,
`20260724120000_must_change_password.sql`, defaults `false` — the real
admin/auditor accounts already in use are untouched), checked once in
`app/(app)/layout.tsx` right after `getCurrentProfile()` and redirected to a
new top-level `/change-password` route (outside the `(app)` group — no
sidebar, no loop risk, same reasoning as `/login` living outside it) if set.
That route uses the app's normal Ink/Teal design tokens, not `/login`'s own
soft-white treatment — SPEC.md's "Login route visual treatment" section
scopes that styling to `/login` alone. The password-change action itself is
self-service (the signed-in session proves identity), but clearing the flag
requires the admin client since `profiles_update` RLS is ADMIN-only (phase
1) — same "privileged write, permission checked in application code" shape
as everywhere else, where the check here is simply "this row is the calling
session's own." `lib/users/actions.ts`'s `createUser()` now sets
`must_change_password: true` on every new account by default, so this
protection isn't specific to the seven accounts created here — any future
admin-created user gets it too.

**Access verification** (the task's explicit ask, not assumed): read
through every department-scoped action a `DEPARTMENT_USER`/`STOREKEEPER`
can reach (`lib/sales/actions.ts`'s `resolveDepartmentAccess`,
`lib/movements/actions.ts`'s `applyMovementScope`, `lib/ledger/actions.ts`'s
`assertDepartmentAccess` from phase 7) — all key off `profile.departmentId`
from the session-derived profile, never a client-supplied id, and all
reject rather than silently redirect if a scoped role's own department
doesn't match; two `DEPARTMENT_USER`s in the same department therefore see
identical data for it, by construction, not by extra code. No gap found;
nothing changed here besides confirming it. Verified end-to-end with a
temporary Playwright script (installed, used, removed) against two
throwaway test accounts (created and deleted — the seven real accounts'
own first-login prompts were never consumed by this): the forced
`/change-password` redirect fires on sign-in and blocks every other route
until resolved, a new password persists across a fresh sign-in, and a
`STOREKEEPER` is redirected away from `/reconcile/reports`, `/history`,
`/compare` and `/reconcile` while still reaching `/purchases`. Seven real
accounts confirmed created with the correct role/department/
`must_change_password=true` via a direct database read (not just the
script's own report).

**Loading & navigation feedback (follow-up, no phase number).** User-reported
symptom: clicking any nav item or link produced a silent pause — nothing
visible happened until the new page suddenly appeared — which read as the
app being unresponsive, especially on the heavier screens (ledger, history,
reports, movements, dashboard) where a Supabase round trip is genuinely
~600-700ms (the same figure the "Search performance" follow-up measured).
See SPEC.md's new "Loading & navigation feedback" section for the full
mechanism writeup; summary of what changed:

- Added `nextjs-toploader` (new dependency — confirmed as the right call
  before adding it: the App Router has no built-in global route-change
  event, so a top progress bar needs either this exact library's
  click-listener + patched-history-API approach or a hand-rolled copy of the
  same thing; reached for the maintained version rather than reimplementing
  it) mounted once in `app/layout.tsx`, Teal, 3px, no spinner icon.
- Added `components/ui/Skeleton.tsx` — dependency-free primitives
  (`SkeletonPage`, `SkeletonTable`, `SkeletonStatRow`, `SkeletonListRows`,
  `SkeletonFormCard`, `SkeletonSpinner`, plain CSS `animate-pulse`, no client
  JS) — and a `loading.tsx` for every one of the 35 route segments under
  `app/(app)`, each sized to that screen's real column/row/action count so
  the skeleton→content swap doesn't shift layout. `ReportsTabsSkeleton`
  (`app/(app)/reconcile/ReportsTabsSkeleton.tsx`) is a small shared piece
  used by the five loading screens under the reports-hub/investigation tabs,
  mirroring the existing `ReportsTabs.tsx` precedent of one shared local-nav
  component for that group of routes.
- Added `.skeleton-in` (`app/globals.css`) — a 160ms fade-in with a 120ms
  `animation-delay` and `animation-fill-mode: backwards` — so a skeleton is
  present but invisible for the first 120ms of any navigation; a load under
  that threshold never visibly flashes one. Pure CSS, no JS timer, so it
  can't drift or race.
- `components/app-shell/Sidebar.tsx` now tracks the just-clicked href in
  local state and highlights it immediately rather than waiting on
  `usePathname()`, which only updates once the route actually lands — on a
  slow fetch that could otherwise lag the visible tap-acknowledgement by
  seconds. Self-clears via a `useEffect` keyed on `pathname`.

Verified with a temporary Playwright script (installed, used, removed, same
pattern as every prior phase) driving a throwaway test-admin account against
the real dev server with the browser's network artificially throttled
(400ms latency, ~750kbps) so the loading states were actually observable: a
click on a sidebar item highlighted it and started the top bar within one
frame, before the route changed; `/ledger`'s skeleton (sized to its real 7
columns) appeared and stayed until the real header and data rendered;
`/movements` rendered its real table with real seeded rows after the same
sequence; a direct test of the `.skeleton-in` CSS itself (inject the class,
read computed opacity at 0ms and 60ms) confirmed it stays at `opacity: 0`
for the first 120ms regardless of how fast a load resolves, which is what
actually guarantees no flash on fast pages — a real "fast navigation"
couldn't be staged end-to-end for this check, since the CDP network
throttle used to make the *slow* case observable only affects the browser,
not the dev server's own outbound fetches to the real remote Supabase
project. 380px checked on the dashboard and ledger (both skeleton and
loaded states): no horizontal overflow either way. `npm run build` (Next
15.5.20, Turbopack) confirmed a clean production build with all 35 new
`loading.tsx` files and the new dependency. The throwaway test account and
script were both removed afterward, same as every prior phase's Playwright
verification.

**Admin-assigned passwords (follow-up, no phase number).** The Users screen
(phase 2) could only ever hand a new account a random auto-generated temp
password, and had no way at all to change a user's password once created —
with no SMTP provider configured (unchanged since phase 2), there's no
"forgot password" email flow, so a locked-out account had no recovery path
short of a one-off script like `_create-staff-accounts.mjs`. Scope confirmed
before building, since it touches an existing access-control decision:

- **Stays ADMIN-only** — no AUDITOR access to user management. SPEC.md's
  role table scopes AUDITOR to "counts, variances, reconciliation"; asked
  and confirmed this wasn't meant to change.
- **Password reset added to the edit screen**, not just account creation —
  this is what actually makes it a recovery path.
- **Every admin-set password is always one-time**, no opt-out — forces
  `/change-password` on next sign-in exactly like the existing auto-generated
  temp password (the redirect gate in `app/(app)/layout.tsx` needed no
  changes, since it already keys off `profiles.must_change_password`
  regardless of who set the password or why).

`lib/users/actions.ts`'s `createUser` gained an optional `customPassword`
(validated to ≥6 characters — `supabase/config.toml`'s own
`minimum_password_length`, and the deployed project already accepted a
5-character password in the staff-account run, so this is a floor, not a
new restriction); omitting it keeps today's auto-generate behaviour exactly
as before. A new `setUserPassword(id, customPassword?)` — same validation,
same ADMIN-only `requireRole` guard — calls
`admin.auth.admin.updateUserById()` and sets `must_change_password: true`,
sharing the same resolve/validate helper as `createUser` so the two can't
drift on what counts as an acceptable password.

Two small components now sit under `app/(app)/users/` shared by both forms:
`PasswordChoiceFields` (an auto-generate/type-your-own `Chip` toggle —
reused `components/ui/Chip.tsx` rather than inventing new toggle styling,
since it already has the 44px-touch-target pill treatment this needed) and
`TempPasswordReveal` (the "copy this once" result screen, extracted from
`CreateUserForm`'s own success state, now also used by `EditUserForm`'s
reset flow). `EditUserForm` gained a "Set new password" section, gated
behind `components/ui/ConfirmDialog.tsx` (the same component department
deactivation already uses) since setting a new password immediately
invalidates whatever the user was signing in with — the dialog states that
consequence before it happens, not after.

Verified with a temporary Playwright script (installed, used, removed, same
pattern as every prior phase) against a throwaway test-admin account:
created a user with a custom password and confirmed signing in with it
redirected straight to `/change-password`; used "Set new password" on an
existing test account with a different custom value and confirmed the old
password stopped working while the new one signed in (also forced to
`/change-password`); confirmed the auto-generate path on both forms still
produces a working temp password unchanged; 380px layout on both forms
showed no horizontal overflow. Test accounts and script removed afterward.

**Bulk unassign products from a department (follow-up, no phase number).**
The Products page's row-selection toolbar (phase 2) could already bulk
*assign* several products to a department at once, but unassigning was
always one product at a time (unchecking a department on that product's own
edit screen, or removing it from `/departments/[id]`'s product manager) —
asked for the symmetric bulk operation on the Products page itself.

`lib/product-assignments/actions.ts` gained
`removeProductsFromDepartment(departmentId, productIds[])`, placed next to
the existing single-product `removeProductFromDepartment` and mirroring
`addProductsToDepartment`'s shape exactly — a bulk delete instead of a bulk
upsert, same ADMIN-only guard, same `revalidatePath` pair. A pair that isn't
currently assigned is a harmless no-op, same as `addProductsToDepartment`'s
existing `ignoreDuplicates` behaviour on an already-assigned pair.

`ProductsTable.tsx`'s toolbar (unchanged trigger — checkboxes are already
visible on every row, ticking one already reveals this toolbar, confirmed
before building that no separate "Select" mode toggle was wanted) gained a
second button, **Unassign**, sharing the same department `<Select>` the
existing Assign button already uses rather than adding a second dropdown.
Unlike Assign (no confirmation), Unassign opens
`components/ui/ConfirmDialog.tsx` — the same component department
deactivation already uses — naming the exact count and department before
anything happens, since this is a removal rather than an addition (asked
and confirmed before building). Confirming clears the selection and department
choice and calls `router.refresh()`, mirroring `assignSelected`'s existing
cleanup exactly.

Verified with a temporary Playwright script (installed, used, removed, same
pattern as every prior phase) against real department/product data: selected
two products with a real, live assignment to a real department (the two
lowest product codes assigned there, chosen deliberately so they'd land on
the Products page's first 50-row page regardless of how many products that
department has), unassigned them via the new button, confirmed via a direct
database read (not just the UI) that the `product_assignments` rows were
actually gone, and confirmed `/departments/[id]`'s product manager no longer
listed them. Since this touches real assignment data rather than synthetic
test rows, the exact same rows — including `shelf_order`, which a UI
re-assign would have reset to null — were restored directly afterward and
verified to match the pre-test state exactly.

One unrelated finding from this pass, not fixed here: at 380px the Products
page's own header overflows horizontally — `Reason codes` / `Export CSV` /
`Import CSV` / `Add product` don't wrap in `PageShell`'s actions slot, which
has no `flex-wrap`. Confirmed via measurement that this is pre-existing (the
overflow is the header's action buttons specifically, present with or
without the selection toolbar open) and not something this change
introduced — flagged for a future pass rather than folded into this one,
since fixing an unrelated screen wasn't part of what was asked here.

**Stock ledger shelf order (bug fix, no phase number).** `/ledger` was
showing products in whatever order `get_department_balance` happened to
return them — the function has no `ORDER BY`, and that order turned out to
read as alphabetical by product name, not the department's actual shelf
order the take-stock/reconcile screens already use. `getLedgerData`
(`lib/ledger/actions.ts`) now fetches each product's `shelf_order` from
`product_assignments` alongside the balance call and sorts rows with the
exact same shelf-order-first, name-fallback comparator
`listDepartmentAssignments` (`lib/product-assignments/actions.ts`) already
uses for the department's own product manager — so the ledger now reads in
the same order as everywhere else shelf order matters. Both `/ledger/export`
and `/ledger/export-pdf` call `getLedgerData` too, so both picked up the fix
for free with no changes of their own. Verified with a throwaway read-only
script (installed, used, removed) against real department data: confirmed
the raw RPC order was indeed alphabetical-by-name (reproducing the reported
bug), then confirmed the new sort produces ascending `shelf_order` with
every shelf-ordered product ahead of any unordered ones — `ledger/page.tsx`
renders `data.rows` directly with no further reordering, so this is the
only place the fix needed to happen.

**Movements removed from DEPARTMENT_USER (access change, no phase number).**
`lib/nav.ts`'s Movements item dropped `DEPARTMENT_USER` from its roles.
Matched at every layer this app already uses for a restricted screen, not
just the nav entry (a hidden link alone doesn't stop a direct URL): both
`app/(app)/movements/page.tsx` and `app/(app)/movements/[id]/page.tsx` gained
`if (profile.role === "DEPARTMENT_USER") return <AccessDenied />;`, same
`AccessDenied` pattern Purchases/Requisitions already use for their own
narrower role sets. The three underlying `lib/movements/actions.ts`
functions (`listMovements`, `listMovementsForExport`, `getMovementDetail`)
each gained `requireRole(profile, ["ADMIN", "AUDITOR", "STOREKEEPER"])` —
these are Server Actions reachable on their own, not just through the pages
that call them (`listMovementsForExport` also backs `/movements/export`'s
CSV download), so the page-level guard alone wouldn't have been enough,
matching CLAUDE.md's standing "check the caller's role in application code"
rule. The now-dead `DEPARTMENT_USER` branches inside `applyMovementScope`
and `getMovementDetail`'s own department-touch check were removed rather
than left as unreachable code, since that role can no longer reach either
function. SPEC.md's nav table and its Movements-scoping note updated to
match — Stock ledger is unaffected and still shows all four roles.

Verified with a temporary Playwright script (installed, used, removed, same
pattern as every prior phase) against four throwaway test accounts, one per
role: ADMIN/AUDITOR/STOREKEEPER all still see the nav item and can reach
`/movements`; DEPARTMENT_USER's nav hides it and hitting `/movements`,
`/movements/[id]`, and `/movements/export` directly all correctly block
(AccessDenied on the two pages, a redirect away on the export route) rather
than silently no-op or 500.

**Opening balances default date (bug fix, no phase number).** Reported
symptom: an admin set an opening balance for Roof-Top Bar's Water (63
bottles), the stock ledger showed it correctly, but a department user
trying to record a sale for it saw "Opening 0 · received 0." Root cause
confirmed against the real data before changing anything: the Opening
balances screen (`OpeningBalanceForm.tsx`) defaulted its as-at date to
**today**, while Sales entry and Take stock both already default to
**yesterday** (`lib/dates.ts`'s `yesterdayIso()`, deliberately, per SPEC.md
— "defaulting to today invites off-by-one phantom variances"). The opening
balance was recorded with `business_day = 2026-07-27`; `get_department_balance`
only folds an `OPENING` movement into `opening_qty` for dates on or after
its own `business_day` (`supabase/migrations/20260724090100_opening_balances.sql`,
by design — an opening figure shouldn't apply retroactively to a date
before it was certified), so querying as at 2026-07-26 correctly returned
0. Not a bug in the balance function or in per-department scoping — a
direct query confirmed the same product correctly carries independent
balances per department (VIP Bar 75/74, Roof-Top Bar 63/63, Mini-Mart
unassigned) — purely a same-day gap from the two forms disagreeing on what
"today" should default to.

Fixed by making `OpeningBalanceForm.tsx` default to `yesterdayIso()` too,
same as the two forms it was disagreeing with — matching, not a new rule.
This prevents the same gap for every future department/product onboarding;
it does **not** retroactively change the already-recorded 2026-07-27 entry
for Roof-Top Bar's Water, which is real production data — left for the
admin to correct via the existing "replace" flow on that screen if they
want it to apply from an earlier date, rather than silently rewritten here.

Verified with a temporary Playwright script (installed, used, removed, same
pattern as every prior phase) against a throwaway test-admin account:
confirmed `/opening-balances`' date input now defaults to the same value
`/sales`' does.

**Reverse a movement from the Movements list (follow-up, no phase number).**
Asked for a way to undo a wrong transaction (a department user's mis-entered
sale, a storekeeper's mis-entered requisition) from an admin account. True
deletion was never on the table — `movements` rows are never updated or
deleted by anyone, for any role, by design (no RLS policy permits it) —
this is an audit system, and a record that can silently vanish defeats the
point. Confirmed with the user that the app's existing **reversal** model
(phase 3 — an offsetting entry that cancels the original out, both stay
visible) already achieves the practical goal ("balance reverts to what it
was"), with one real gap: it only lived on a movement's own detail page
(`/movements/[id]`, `ReverseMovementForm.tsx`), not the list, so correcting
anything meant clicking into every row first.

Added `app/(app)/movements/MovementRowActions.tsx` — a "Reverse" button
using `components/ui/ConfirmDialog.tsx` (already the app's standard
consequential-action confirmation, used for department deactivation,
password reset, bulk unassign) with the required reason field rendered
directly in its `description` slot rather than a bespoke modal, since
`ConfirmDialog` already accepts arbitrary `ReactNode` there. Calls the same
`reverseMovement()` action the detail page's own form already calls —
nothing about what a reversal *does* changed, only where it can be
triggered from. Wired into `/movements`' desktop table (new trailing
Actions column) and mobile cards, which needed restructuring first: the
whole card used to be one `<Link>` to the detail page, and a button can't
safely nest inside an anchor, so the header line stays a `<Link>` and a
separate actions row (`View details` + `Reverse`) was added below it,
matching `ProductsTable.tsx`'s existing Edit/Deactivate row pattern.

While reading `reverseMovement()` for this: it only checked
`requireRole(profile, ["ADMIN", "STOREKEEPER"])` — the "storekeeper can't
reverse an OPENING movement" and "storekeeper can only reverse within their
own department" rules were real, but only existed as the detail page's
client-side `canReverse` display logic, never re-checked by the action or
`post_movement_reversal` itself. Since this change adds a second UI entry
point into the same function, and CLAUDE.md's standing rule is not to trust
that a client-side check actually ran, `reverseMovement()` now re-checks
both directly (mirroring `getMovementDetail`'s existing STOREKEEPER
department-touch check) before calling the RPC. Pre-existing gap, not
introduced by this change, but a two-line fix in a function already being
touched here rather than left for later.

Verified with a temporary Playwright script (installed, used, removed, same
pattern as every prior phase): posted a throwaway movement via direct RPC
call, reversed it from the Movements list (not the detail page) as a
throwaway ADMIN account, confirmed the row picked up the Reversed tag after
`router.refresh()` and the reversal is visible from `/movements/[id]`;
confirmed an empty reason is rejected; confirmed a throwaway STOREKEEPER
account is blocked — via a direct call to `reverseMovement()`, not just by
the button being hidden — from reversing an `OPENING` movement and from
reversing a movement touching a different department; confirmed 380px
renders the new mobile actions row without overflow. The throwaway
movement was reversed (not deleted, per the model this feature itself
implements) and all test accounts removed afterward.

**Shared messages (new feature, no phase number).** Requested: one room
every signed-in user — any role, any department — can post to and read,
live, no refresh needed. Explained the tradeoffs and confirmed before
building (see SPEC.md's new "Shared messages" section for the full
model): truly live via Supabase Realtime rather than a refresh/poll
pattern (the first live feature in this app); no editing or deleting a
message, ever, for anyone including admins, same rule `movements` already
lives by; all four roles included; plain text only for this pass, no
attachments.

Two migrations — `20260729090000_messages.sql` (table, one RLS policy,
added to the `supabase_realtime` publication) and
`20260729090100_messages_author_denorm.sql` (adds `author_name`/
`author_role` directly on the row) — the second one exists because this
phase's own read/write split surfaced a real constraint while building, not
because it was planned that way: a Realtime `INSERT` payload is the raw row
only, and `profiles_select`'s existing RLS (`id = auth.uid() or admin`)
means a browser session receiving someone *else's* live message can't
resolve their name the normal way (a join), so `postMessage()`
(`lib/messages/actions.ts`) writes the poster's own already-known name/role
alongside the message instead. `messages_select` is the one and only RLS
policy on the table — no insert/update/delete policy for anyone; writes go
through the same service-role/admin-client path every other write in this
app already uses (`postMessage()`), which still triggers a Realtime
broadcast to every subscriber regardless of which client wrote the row,
since Realtime listens to Postgres's own replication stream.

`app/(app)/messages/` — `page.tsx` (no role guard, everyone allowed;
server-renders the last 100 messages via `listRecentMessages()`) and
`MessagesPanel.tsx` (client component: opens a Realtime channel on mount
via `lib/supabase/client.ts`, appends new rows as they arrive, auto-scrolls
to the latest). Deliberately no optimistic send — the composer waits for
the same Realtime event every other open tab gets, including the sender's
own, rather than rendering a local echo that would need reconciling against
the real row. New "General" nav group (`lib/nav.ts`), placed first/above
"Audit" since this is the one screen every role can reach regardless of
what else they can. `loading.tsx` added matching the established loading
pattern (SPEC.md's "Loading & navigation feedback" section).

Verified with a temporary Playwright script (installed, used, removed, same
pattern as every prior phase): **two browser contexts signed in as two
different throwaway test accounts simultaneously** — posted a message from
one and confirmed it appeared in the other's already-open page with no
reload, confirmed all four roles can reach `/messages` and post, confirmed
an empty/over-length message is rejected, confirmed no edit/delete
affordance exists anywhere in the UI, confirmed 380px renders the message
list and composer with no horizontal overflow. Unlike every other feature's
verification, the test messages this created are real, permanent rows the
instant they post — there's no reversal-equivalent to correct a message
with — so leaving fake content sitting in a real shared chat forever
wasn't acceptable; the script hard-deleted its own two test rows directly
via the admin client once verification passed (a backend cleanup of the
script's own fixtures, not a capability the app exposes to any user — the
table's RLS still grants no one a delete).

**Premium redesign — phase 1: shell + Dashboard (new visual direction, no
phase number).** User shared a reference screenshot and asked for the
app's look upgraded to something more premium/classy — a real departure
from the two-colour (Ink/Teal), icon-free, flat/hairline-border system
`SPEC.md`'s Design tokens section and `design/ui-draft.html` have governed
for every screen built so far. Confirmed before building, since it touches
load-bearing, previously-settled conventions: palette shifts toward the
reference's darker charcoal tone rather than keeping Teal as the one
accent; icons added via a new dependency, `lucide-react`; and — given the
size (every one of ~40 screens) — rolled out as design-system-and-shell
first, then just the Dashboard as one full-page preview, with every other
screen's content deliberately left on the old system until that's approved.

New tokens added to `app/globals.css` **alongside** the existing ones, not
replacing them (`--charcoal`/`--charcoal-active`/`--charcoal-muted`,
`--radius-premium: 12px`, `--shadow-premium`) — the ~35 unmigrated screens
still render with the original tokens untouched, so adding these couldn't
and didn't change anything on those pages. `components/ui/Card.tsx` and
`Stat.tsx` gained an additive `variant="premium"` prop (default stays the
original flat look) rather than being rewritten, so every existing call
site elsewhere in the app is unaffected — only `app/(app)/page.tsx`
(Dashboard) opts into it.

The app shell changed more structurally than a token swap: the reference
shows a full-width top bar (brand + signed-in user + sign-out) sitting
above the sidebar, not the sidebar owning that content in its own top/
bottom blocks the way it did before. New `components/app-shell/Header.tsx`
holds all of that now; `Sidebar.tsx` is nav-only (icons — one lucide
component per `NavItem`, a field added to that type in `lib/nav.ts` —
charcoal background, solid pill active state, section headers as bold
dark-on-dark text instead of the old uppercase-tracked treatment).
`AppShell.tsx` changed from a pure horizontal split to a vertical stack
(`Header` on top, sidebar+content row below, each of sidebar/content
scrolling independently within a `h-screen` outer frame) so the sidebar's
nav stays visible regardless of scroll position without needing to hardcode
Header's pixel height anywhere. The mobile hamburger moved from
`PageShell.tsx` into `Header.tsx` along with everything else that's now
persistent global chrome — which left `components/app-shell/drawer-context.tsx`
with no remaining caller once `PageShell` stopped needing it (`Header` gets
`onOpenDrawer` as a plain prop from `AppShell` instead, no longer deeply
nested the way the old sidebar-embedded hamburger was), so it was deleted
rather than kept as unreachable code. `PageShell.tsx` itself keeps its
existing job (title/subtitle/actions) — restyled, not restructured — and
rolls out to all 40 pages immediately along with the rest of the shell,
same as the shell inherently has to (can't have "new sidebar on some pages,
old on others"); only the Dashboard's own inner content (stat tiles,
tables) is what's actually gated behind the "one page for approval" rule.
The Dashboard's "Start count" button was deliberately left on the existing
teal `Btn` — button treatment wasn't in this pass's file list and doesn't
block reviewing the direction; a premium `Btn` variant is a natural
addition once/if the wider rollout is approved.

`/login` untouched, per its own already-established separate-treatment
precedent (see "Login route visual treatment" in SPEC.md) — this redesign
doesn't apply there any more than the main system ever did.

Verified with a temporary Playwright script (installed, used, removed,
same pattern as every prior phase): real screenshots taken (not just
pass/fail assertions, since this is a visual change) at 1440px and 380px
(including the mobile drawer open) and shown to the user directly as the
actual review artifact; confirmed unmigrated pages (`/movements`,
`/products`) still render with the original flat styling correctly inside
the new shell; confirmed `/login` is pixel-for-pixel unaffected; confirmed
no console errors. No dependency beyond `lucide-react`; nothing here
touches the database.

**Premium redesign — phase 2: correction + full rollout (no phase number).**
Phase 1's preview had two things wrong, corrected directly against the same
reference screenshot: the sidebar was built dark/charcoal, but the
reference is a **white background with black text for nav items and grey
for inactive/secondary text** — a misreading, not a design choice, fixed in
`Sidebar.tsx` (`bg-white border-r border-n200`, active item `bg-n100
text-ink font-medium`, inactive `text-n600`). Separately, asked for every
teal-coloured button to become "slightly grey."

Rather than hunting down every `bg-teal`/`text-teal` usage across the ~45
files that had them (a direct consequence of this codebase's own
discipline — CLAUDE.md's Conventions section has always required routing
every colour through the shared tokens, never a hardcoded hex — which is
exactly what made this a one-place fix instead of a 45-file one), the
token itself was renamed and recoloured: `--teal: #0F766E` →
`--graphite: #6B7280` in `app/globals.css`, then every `text-teal`/
`bg-teal`/`border-teal`/`border-t-teal`/`outline-teal`/`accent-teal`
Tailwind utility across `app/`, `components/`, and `lib/` (excluding
`lib/pdf/theme.ts`, PDF export styling — a genuinely separate system, out
of scope since the ask was specifically about buttons) mechanically
renamed to its `-graphite` equivalent via `sed`, verified safe first by
confirming grep found no other meaning of the substring "teal" anywhere in
scope. A proper rename rather than just repointing `--teal`'s value was
deliberate — leaving a variable named "teal" holding a grey hex would be
exactly the kind of misleading code CLAUDE.md's own quality bar exists to
prevent. `/login` and `lib/pdf/theme.ts` were excluded from the rename (the
former has its own separate treatment and doesn't reference the shared
tokens at all; grep confirmed only its comments mentioned "teal" by name,
updated for accuracy) — both explicit, unchanged scope boundaries. The now
fully-unused `--charcoal`/`--charcoal-muted` tokens from phase 1's sidebar
attempt were deleted rather than left as dead code; `--charcoal-active`
stays, still used by the header's sign-out pill.

**Full rollout**, achieved the same way: `components/ui/Card.tsx` and
`Stat.tsx`'s `variant` prop default flipped from `"default"` to
`"premium"` — a two-line change that put the shadow/rounded-corner
treatment on every screen's cards and stat tiles at once, no per-page
edits needed (`"default"` stays available as an explicit escape hatch).
Combined with the shell (already global since phase 1) and the token
rename (global by construction), this completed the redesign across all
~40 screens without touching most of their files at all — confirmed by
grep: only the Dashboard's own file was edited directly (to drop the now-
redundant explicit `variant="premium"` props phase 1 had added, since
premium is the default now), every other page picked the new look up
automatically through its existing `<Card>`/`<Stat>` calls. SPEC.md's
Design tokens section rewritten to describe this as the current system
rather than a preview, and to note `design/ui-draft.html` is now a
historical reference for anything past `/login`, not the authoritative
source it was originally.

Verified with a temporary Playwright script (installed, used, removed,
same pattern as every prior phase): screenshots taken and shown directly
across six pages (Dashboard, Movements, Products, Users, Departments,
Sales history) confirming the corrected white/black sidebar and grey
accent render consistently everywhere, not just where it was hand-edited;
computed-style checks confirmed the sidebar's background is literally
`rgb(255, 255, 255)` and `--graphite` resolves to `#6b7280`, not asserted
by eye alone; 380px checked on Dashboard and Movements; no console errors
across any page visited; `/login`'s files confirmed to have zero
functional diff (comment-only changes, verified via `git diff`).

**Grouped history + receipts, requisition history, non-stocking departments
(new features, no phase number).** Three related asks, planned and
confirmed together (see SPEC.md's "Non-stocking departments" and "Grouped
history & receipts" sections for the settled model): Sales history grouped
into one line per batch opening into a receipt view matching a reference
image; the same treatment for Requisitions, which had no history screen at
all before this; and a department flag for places like a kitchen that
receive transfers but never hold a ledger.

Researched before planning, not assumed: `RequisitionBatchForm.tsx`'s
"product must be assigned to the destination" rule turned out to be
**UI-only** — neither `validate_movement` (the DB trigger) nor
`post_requisition_batch` (the RPC, which only balance-checks the *source*
central-store side) reference `product_assignments` at all. This is what
made waiving it for non-stocking departments a pure application-layer
change (`searchProductsForRequisition` fetches the destination's
`stocks_products` flag and marks every result `assignedToDestination: true`
when it's false) with no migration to the trigger/RPC needed. Similarly,
`get_department_balance`'s `assigned_products` CTE inner-joins from
`product_assignments` — a department with zero assignment rows returns
zero rows, full stop, regardless of real movement history — confirming a
non-stocking department genuinely can't have a normal ledger and needs its
record to come from somewhere that doesn't go through that function at all
(Requisition history, confirmed with the user as sufficient rather than
building a separate "receipts" screen).

`departments` gained one column, `stocks_products boolean not null default
true` (`20260729100000_department_stocks_products.sql`) — every existing
department keeps today's behaviour unchanged. The central store can never
be flagged non-stocking (`lib/departments/actions.ts` forces it `true`
whenever `isCentralStore` is true, regardless of what the form submitted —
it's the source of every transfer in the app). `DepartmentForm.tsx` gained
a toggle with copy explaining the consequence before it's saved, not after.
Five department-list call sites (`listLedgerDepartments`,
`listOpeningBalanceDepartments`, `listCountDepartments`,
`listDashboardDepartments`/`getDashboardData`, `listSalesDepartments`) each
gained one `.eq("stocks_products", true)` — confirmed before building that
this should extend to Sales entry too, same reasoning as Take Stock: no
ledger means no opening/received figure to check an oversell against, so
there's nothing for that screen to offer such a department either. Sales
entry's `DEPARTMENT_USER` path (`app/(app)/sales/page.tsx`) gets its own
department directly rather than through that list, so it needed its own
explicit check too — added, with a link to Requisition history instead of
a broken sales form.

**Grouped history**: `listSalesHistoryGroups`/`listRequisitionHistoryGroups`
(`lib/sales/actions.ts`, new `lib/requisitions/actions.ts`) reuse each
screen's existing scope/filter helper unchanged, fetch matching
`movements_detail` rows once (capped like the CSV export already is), group
them client-side by business_day+department+created_by, then paginate the
**groups** — never the raw rows, so a batch can't be split across two
pages. Sales groups by `from_department_id`; Requisitions groups by
`to_department_id`, since `from_department_id` is always the central store
on every requisition row and grouping by it would tell you nothing.
Confirmed before building: a second, separate batch hitting the same
department on the same day (a different `created_by`) is its own
group/receipt, not merged into the first one.

**Receipt view** (`components/receipt/ReceiptView.tsx`): addressed by query
string (`?department=&day=&by=`) rather than a path segment, since a group
has no single row/id of its own. Deliberately outside the app's normal
Ink/Graphite system — black-and-white/grey only, a dark gradient header
card (`linear-gradient(165deg, var(--ink), #000)`, inline `style` rather
than a Tailwind gradient utility, to sidestep any Tailwind v4
gradient-utility-naming uncertainty entirely) above a clean white
line-items card using the redesign's existing `--radius-premium`/
`--shadow-premium` tokens. Override/reversed lines get a small monochrome
tag here, not this app's usual amber/red — a receipt stays black-and-white,
no exceptions, even where every other screen uses colour for exactly this
kind of flag. A totals row (item count + total quantity) was added as the
"make it detailed" ask, beyond what the reference image itself showed.
Each receipt also gets a matching PDF export
(`lib/pdf/ReceiptDocument.tsx`) reusing `lib/pdf/theme.ts`'s existing
font/colour setup — visually simpler than the on-screen version (a solid
dark bar instead of a gradient; react-pdf's own gradient primitives were a
reliability tradeoff not worth taking for what's a print/save convenience,
not the thing that was asked to match the reference image exactly).

Requisitions' CSV export deliberately reuses the existing `/movements/export`
route (`?type=REQUISITION`, plus whatever filters are active) rather than a
new duplicate export route — Movements already exports exactly this data,
filtered.

New "Requisition history" nav item (`lib/nav.ts`), same role set Sales
history already uses (ADMIN, AUDITOR, STOREKEEPER, DEPARTMENT_USER) — the
last one scoped to their own department by the existing
`applyMovementScope`-style pattern, which is what makes this page double as
a non-stocking department's own record, per the confirmed plan.

Verified with a temporary Playwright script (installed, used, removed,
same pattern as every prior phase) against real data: flagged a real
department non-stocking (the script re-derived "a real non-central
department" fresh on every run via an unordered query — Postgres doesn't
guarantee row order without `order by`, so this picked a different
department each run; one early run crashed mid-test on a bad selector
before its own restore step ran, leaving MINI-MART stuck on
`stocks_products = false` until the next manual pass caught and fixed it —
worth remembering for any future script that mutates real rows: restore
logic must run in a `finally`, not just at the end of the happy path),
confirmed it disappeared from Take Stock/Compare/Opening balances/Ledger
department pickers but still appeared as a Requisitions destination;
requisitioned a product to it that had never been assigned there and
confirmed it posted with no assignment-gate error; confirmed the transfer
showed up correctly in its own (query-string-filtered) Requisition history
receipt; reverted the department back to stocking afterward. Both new
receipt views screenshotted against real data and shown directly, since
matching the reference image was the actual point — same verification
approach as the premium redesign's own screenshots.

**New finding, worth recording for future verification scripts**: a
throwaway test account that has posted even one movement can never be
deleted afterward, only deactivated — `movements.created_by` references
`profiles(id)` with no cascade, and movements are immutable by design (see
above), so `auth.admin.deleteUser()` fails with a `23503` foreign-key
violation the moment the account has any movement (including a reversal)
attributed to it. Earlier phases' test-account cleanups never hit this
because those test accounts' movements were themselves always reversed
*and the account deleted before this constraint was ever exercised by a
script that both posted a real requisition and then tried to delete the
poster* — this task's script was the first to do both. The correct cleanup
in that situation is the same one this app already uses for real staff
offboarding: set `is_active = false` rather than deleting the row. The
throwaway "History Test" ADMIN account from this verification is left in
`profiles` deactivated for this reason (id `d164b250-a649-484c-88e2-4b0f731f59ab`) —
its four requisition/reversal pairs are real, harmless (net-zero, matching
the balances they had before), and permanently part of the audit trail by
design, exactly like every other reversed test movement this project's
phase log already documents keeping.

**Carry-forward blanks (requested change, no phase number).** Uncounted
products finishing a count used to zero-fill; the user wanted them recorded
at their previous/expected value instead, so an uncounted product doesn't
read as an entirely missing shortage. Asked four clarifying questions
before writing anything (which figure exactly; visibly flag it or not; keep
the confirmation step or finish silently; replace zero-fill or offer both)
— all four answered with the recommended option, which the design below
implements literally.

**Migration** (`20260730090000_carry_forward_blanks.sql`): `count_lines`
gains `is_auto_filled boolean not null default false`. `finish_count
_session`'s `p_zero_fill_blanks` param is renamed `p_carry_forward_blanks`;
instead of setting blank `physical_qty` to 0, it's set from `get_department
_balance(department_id, as_at_date).closing_qty` — the exact same balance
call the function's next statement already runs to freeze `expected_qty` —
so "carried forward" and "expected" land on the same number and the line
tallies. (A line whose product doesn't appear in that balance result at
all — e.g. deactivated after the session's snapshot — still falls back to
0, the same edge case the old zero-fill covered.) `record_count
_adjustment` now also clears `is_auto_filled` on every correction, since a
correction is always a real, asserted figure, whether the line was
carried-forward before or not. `count_sessions_summary` gained
`not_counted_count` (null while `DRAFT`, same convention as
`variance_count`/`variance_value`).

**Why the fill value is `expected_qty` and not literally "yesterday's
closing"**: they're the same number for the overwhelming majority of
products (nothing moved for them on the day being counted), but they can
diverge if a movement was posted for that specific product on the exact
business day being counted — using `expected_qty` (which already includes
that movement) means the uncounted product still tallies against the books
as they stand today; using a literal prior-day figure while ignoring
today's own recorded movement would instead manufacture a variance on
exactly the products nobody checked, the opposite of the ask.

**Visibility** (the second confirmed question — never let this be confused
with a real physical count): `getCountLinesForCounting` now also selects
`is_auto_filled` (safe — a boolean flag, not the hidden figure itself,
always `false` during `DRAFT` since nothing's been carried forward yet).
Take Stock shows "Not counted — carried forward" under any such line once
finished; the value itself is never guessed client-side and shown
optimistically (phase 5's blind-counting rule means the client doesn't
know it) — `doFinish` re-fetches `getCountLinesForCounting` after a
carry-forward finish (session is no longer `DRAFT`, so this is safe) rather
than locally setting blanks to a guessed string the way the old zero-fill
path used to. Compare stock's "only shows what doesn't tally" filter
becomes `flag !== 'tally' || bookDiffers || isAutoFilled` (both the live
table and `CorrectDialog`'s local recompute, and the CSV export), tagged
"Not counted" — shown *instead of* "Tally", not alongside it, since "tally"
implies verified and this explicitly isn't. `/sessions` gained a "Not
counted" column. The session audit trail's "finished" event now states how
many products were carried forward. Reconcile shows a small note on the
rare line that's both carried-forward *and* has a book difference (its
physical figure was never actually verified, which matters context for
whoever's explaining the book-side discrepancy) — carried-forward lines
otherwise never appear in Reconcile at all, since `variance = 0` by
construction means there's nothing to reason about unless a book
difference is also present.

**Third confirmed question** (keep the confirmation step, reworded): the
"N products not yet counted" `ConfirmDialog` is otherwise unchanged, only
its copy ("carry forward their expected values" instead of "record all of
the following as zero") and its button label ("Carry forward expected
values" instead of "Record all as zero"). **Fourth**: zero-fill is gone
outright, not offered alongside carry-forward — `finish_count_session`
still rejects finishing with blanks unless the caller opts into
carry-forward, same shape as the old zero-fill guard, just renamed.

Verified with a throwaway RPC script before touching any application code
(count a couple of lines, leave the rest blank, finish with carry-forward,
confirm blank lines' `physical_qty` equals `expected_qty` exactly with
`variance = 0` and `is_auto_filled = true`, confirm finishing without
carry-forward is still rejected, confirm correcting a carried-forward line
clears the flag, confirm `count_sessions_summary.not_counted_count` matches
exactly), then a temporary Playwright script (installed, used, removed,
same pattern as every prior phase) against real data: started a real count
via the actual `/count` picker on a 142-product department, counted 2
products through the real inputs, finished via "Carry forward expected
values," confirmed the take-stock screen's "Carried forward" note appears
on the real (now safe to reveal) figures, confirmed Compare stock shows
"Not counted" by default without toggling "Show all," confirmed `/sessions`
shows the new column with the exact right count (140 = 142 − 2), and
confirmed 380px renders both screens with no horizontal overflow. Test
session deleted afterward (count sessions carry no immutability
requirement, per every prior phase's own convention).

**Correct a miscount from Reconcile (requested change, no phase number).**
User reported no way to fix a miscount from the Reconcile screen. Asked
before touching anything, since reading the code first showed this control
already existed (same "Correct" button/dialog/`record_count_adjustment`
flow Compare stock uses, wired into `ReconcileScreen.tsx` since phase 6) —
turned out the real issue was discoverability, not a missing feature: a
small text link easy to miss on a screen full of reason chips. Two
follow-up questions nailed the actual ask: (1) make the control impossible
to miss — turned "Correct"/"Raise adjustment" from bare text links into
real bordered `Btn`s (`min-h-11`, matching this screen's existing 44px
touch-target rule); (2) a real gap found while reading the code — clear a
stale reason code when a correction now makes the line tally.

**Reason-clearing** (`20260730120000_clear_reason_on_correction.sql`):
`record_count_adjustment` now clears `reason_code_id`/`note` (and the
`reason_set_by`/`reason_set_at` stamps) whenever the corrected quantity
exactly equals `expected_qty` — a reason that no longer explains anything
real shouldn't linger in the database, invisibly, until someone notices
it's stale (or worse, keeps an `UNDER_INVESTIGATION` line stuck open on
that report forever after the underlying miscount was fixed). Deliberately
scoped: only the *variance* reason is touched; `book_diff_reason_code_id`
is a separate, independent fact (a ledger discrepancy, not a physical
count) and a physical correction has no bearing on it. A correction that
changes the figure but leaves a real variance (doesn't hit an exact tally)
leaves any existing reason exactly as it was — this only fires on the
"now tallies" case, confirmed explicitly before building rather than
assumed. `ReconcileScreen.tsx`'s local-state recompute after a correction
mirrors this (clears `reasonCodeId`/`note`/`reasonSetByName`/`reasonSetAt`
when the new variance is exactly 0), though in practice the line is
usually removed from view entirely at that point anyway
(`removeIfTallies`) — the local clear is for correctness in the one case
where the line stays visible despite tallying physically (it still has a
book difference).

Verified with a throwaway RPC script before touching the UI: corrected a
line to exactly match expected with a reason previously attached — reason
cleared; corrected a *different* line to a new, still-nonzero variance
with a reason previously attached — reason untouched. Then a temporary
Playwright script (installed, used, removed) against a real department:
confirmed "Correct" renders as an actual bordered button element (not a
bare text link), used it through the real dialog to fix a genuine miscount,
confirmed the line disappears from Reconcile's outstanding list the moment
it tallies, and confirmed server-side that the stale reason was cleared
alongside the corrected figure.

**Unread messages badge (new feature, no phase number).** Requested: a
badge count on the sidebar's Messages entry so an unread message is visible
without opening the room. One new column, `profiles.messages_last_read_at`
(`20260731090000_messages_unread.sql`, `not null default now()` — a
STABLE function evaluated once per statement, so every existing profile
backfills to the migration's own run time, not per-row; nobody sees months
of already-seen chat history suddenly flagged unread the moment this
shipped, and a brand-new profile gets the same "nothing before I existed"
baseline). One timestamp per user, not a per-message read-receipt table —
this is a single shared room (phase-less "Shared messages" feature above),
not per-thread messaging, so "everything after this moment, from someone
else" is all any screen needs. `getUnreadMessageCount()`/`markMessagesRead()`
(`lib/messages/actions.ts`) go through the service-role client, same as
`postMessage()` — `profiles_update` RLS is ADMIN-only (phase 1), so this is
the same "privileged write, permission checked in application code" shape
as the password-change flow's own `must_change_password` clear.

**Lives in `AppShell.tsx`, not a per-page component**: it wraps every route
under `(app)` and stays mounted across client-side navigation within that
layout, which is what lets a single Realtime subscription (`messages-
unread-badge`, separate from `MessagesPanel.tsx`'s own `messages-feed`
channel — two independent subscriptions to the same table, not a shared
one; simpler than threading live messages through context for a component
that already works standalone) keep the badge live no matter what screen
the user is on, without them ever opening `/messages`. `app/(app)/layout.tsx`
seeds the initial count server-side via `getUnreadMessageCount()`; from
there AppShell owns it as client state, incremented by the Realtime handler
(skipped entirely for the sender's own messages) and passed down to
`Sidebar.tsx` as a small `unreadCounts` map keyed by nav item — chosen over
a bare number prop so a future badge on a different nav item can reuse the
same shape without a second prop.

**Marking read**: entering `/messages` clears the badge and marks read
immediately; leaving marks read again (belt-and-suspenders). Neither of
those is actually load-bearing on its own for a message that arrives
*while the user is already sitting on `/messages`* — the first real
implementation relied only on that pair, and a throwaway two-account
Playwright test caught the gap: a message sent while the counterpart was
viewing the panel correctly never bumped the client-side badge, but the
"leaving" call is a fire-and-forget promise, and a hard navigation (a real
`page.goto()`, not a same-app `<Link>` click) can abort it before it
completes — so the server-side marker never actually advanced past that
message, and it read back as unread again after a reload. Fixed by having
the Realtime handler itself call `markMessagesRead()` immediately for
every message received while `onMessagesPage` is true, not just at the
entry/exit boundary — the read marker now advances in real time alongside
whatever the user is actually seeing, so no single fire-and-forget call
leaving `/messages` is load-bearing for correctness anymore (kept anyway,
as a redundant safety net).

Verified with a temporary Playwright script (installed, used, removed, same
pattern as every prior phase), two throwaway accounts in separate browser
contexts (created and deleted afterward, along with every message they
posted — this table has no delete policy for any real user, but a direct
service-role cleanup of the script's own fixtures is the same pattern the
Shared-messages feature's own verification already used): a message posted
by one account incremented the other's badge live with no navigation;
the sender never saw their own message as unread; opening `/messages`
cleared the badge immediately and a message arriving while already there
never bumped it; leaving afterward and both a soft and a hard reload all
still read back 0; a further message sent while away incremented the badge
again and that count survived a hard reload (the server-computed value,
not leftover client state). 380px was not re-checked separately — the
badge reuses the sidebar's existing nav-item layout and mobile drawer,
neither of which this change restructured.

**Dark + green redesign (no phase number).** User shared a reference
dashboard (dark sidebar, light inset content panel, green accents, a dark
hero stat tile, a tinted summary card, a dark feature card) and asked for
the whole app redesigned in that direction — same content, more premium,
everything a little smaller. A static HTML sketch of the dashboard
(desktop + phone, real department names, sample figures) was shown and
approved before any code changed; it listed five small additions (business-
day card, "Jump to…" nav filter, messages shortcut with unread dot, "Full
report" link on Repeat variances, a status filter on Today's counts), all
built.

Global by construction, same levers as the premium redesign: one token
rename (`graphite` → `brand`, now green — a `sed` over `app/`,
`components/`, `lib/`, excluding `/login`, `lib/pdf/` and
`components/receipt/`, whose one `text-graphite` link became `text-n600`
to stay black-and-white); the theme type scale shrunk to 11.5/13/15/18/22;
the common arbitrary sizes shrunk one step (13.5→12.5, 13→12.5, 12.5→12,
11.5→11, 15→14, 17→16px); every table's uppercase, filled header row
restyled to small sentence-case grey labels by replacing its shared class
string; inline `bg-white border border-n200 rounded` panels moved onto the
card surface. `/login`'s one theme-dependent class (`text-sm`) was pinned
to `text-[14px]` so it renders pixel-identically under the smaller scale.

Shell rebuilt (`AppShell`/`Sidebar`/`PageShell`; `Header.tsx` deleted — its
brand and user/sign-out moved back into the sidebar, its hamburger into a
mobile-only dark top bar). New `components/app-shell/shell-context.tsx`
exposes AppShell's live unread count to page-level client components
(`MessagesButton`) without prop-drilling through server components; the
business-day label is computed server-side in `app/(app)/layout.tsx`
(`formatShortDate(yesterdayIso())`) to avoid a client/server date mismatch.
Sidebar active-state matching now prefers the most specific item, so
`/requisitions/history` no longer also highlights Requisitions (the old
`startsWith` check lit both). `Card` gained `actions` and `dark`/`tint`
variants; `Stat` gained `hero`, `bars`, `icon`, `footer`; `Tag` became
borderless soft pills; `Btn`'s primary variants became dark Ink;
`ConfirmDialog` and the other modals got the card surface and a blurred
dark backdrop. No hardcoded hex in components — every new colour is a
token (`--red-on-dark`, `--shadow-btn`, `--radius-panel` etc.).

Dashboard (`app/(app)/page.tsx` now only fetches; rendering moved to
`app/(app)/_dashboard/DashboardView.tsx` — a page file can't export
anything but its default, and the split also made the view previewable
with sample data): same data from `getDashboardData()`, nothing new
queried. The stock ledger is a grouped bar chart (opening/received/issued/
closing per department, hover/tap tooltip) with a Chart/Table switch back
to the full table (`LedgerChart.tsx`); its totals row became the green
"Total closing value" card; Today's counts (`CountsTable.tsx`) gained
progress bars and a client-side status filter; Movements today became the
dark card. Tables reflow to stacked cards under 700px.

Verified with a temporary Playwright run against a **local preview route
with sample data** (an uncommitted `app/login-redesign-preview/` page —
`/login*` is public in `middleware.ts` — rendering the real `AppShell`,
`DashboardView` and shared primitives, deleted afterward), not against the
signed-in app: creating a throwaway admin account in the live project was
blocked this session, so real-data screens weren't screenshotted. Checked
at 1440/1024/390px: no page or panel overflow (a 1024px overflow from
grid items' default `min-width: auto` was caught and fixed with
`grid-cols-1`/`minmax(0,1fr)` tracks), no console errors, empty states
(including an all-zero ledger, which now shows a message instead of a
₦0–₦1 axis), and `/login` visually unchanged. `npx tsc`, `npx eslint .` and
`npm run build` all clean.

**Loading spinners, green hover, full-width pages, Sales entry redesign (no
phase number).** Four asks after the dark + green redesign went live:

- *Spinner everywhere something loads*: new `components/ui/Spinner.tsx`
  (`Spinner` — a CSS conic-gradient ring masked to a circle, no new
  dependency; `LoadingPill` — a floating glass "Loading…" pill; `LoadingBlock`).
  Navigation reuses `nextjs-toploader` rather than new route-change
  plumbing: NProgress puts `nprogress-busy` on `<html>` from click until the
  history push, and `.loading-pill` keys off that class (150ms delay so fast
  navigations never flash it). The library only auto-starts on `<a>` clicks,
  so every client component that navigates programmatically (19 filter/form
  files plus `Sidebar`) now imports `useRouter` from `nextjs-toploader/app`
  instead of `next/navigation` — same API, it just starts the bar on push.
  Because the App Router commits the navigation as soon as a `loading.tsx`
  boundary renders (ending NProgress), `SkeletonPage` renders a
  forced-visible `LoadingPill` too, so the pill covers the whole wait.
  `Btn` shows the spinner whenever its children are a plain string ending
  in "…" — every existing `{pending ? "Saving…" : "Save"}` label across ~25
  screens got a spinner with no per-screen edit (explicit `loading` prop
  also available); busy buttons are no longer dimmed. The three product
  searches and the two remaining "Loading…" texts use the spinner too.
- *Light-green hover*: new `--brand-hover` token; all 41 `hover:bg-n50`
  (and the one `group-hover:bg-n50`) became `hover:bg-brand-hover` via `sed`.
- *Fill the screen*: `PageShell`/`SkeletonPage` lost their 1320px cap;
  Start count's form now spans its card in a three-column row.
- *Sales entry redesign* (`app/(app)/sales/SalesBatchForm.tsx` — JSX only,
  every handler, draft/correction/override rule and server action
  unchanged): dark-green hero with the department, business day (glass
  controls) and live product/line/bottle counts; an "Add a sale" card with
  a large search field, animated results, a picked-product panel with
  Opening/Received/Available tiles, a −/+ quantity stepper (Enter adds) and
  a live "closing after this sale" preview; a sticky dark Batch panel with
  animated lines, the zero-sales expander, a big total and a glowing
  bright-green Post button that swaps to a spinner while posting; a
  success screen with an animated check. Motion utilities (`.animate-rise`,
  `.animate-pop`, `.animate-check-pop`, one ease-out curve, off under
  `prefers-reduced-motion`) and glow/focus shadows are tokens in
  `app/globals.css`.

Verified the same way as the previous redesign (a throwaway live account
still isn't available): a temporary, uncommitted preview route rendering
the real shell, skeleton, buttons and table hover, plus a copy of
`SalesBatchForm` whose only change was importing a mock of
`lib/sales/actions` (sample products, a restored draft, slow search and
post). Playwright walked select department → draft restore → search
spinner → results → pick → stepper → add → posting spinner → success at
1600px and 390px: no overflow, no console errors; `nprogress-busy` shows
the pill; a hovered row reads light green. `tsc`, `eslint .` and
`npm run build` clean.


**Production build failure: Google Fonts (fix, no phase number).** The
production deploy of the Sales-entry/spinner merge failed on Vercel while
the identical code had built fine as a preview minutes earlier. The build
log (read via the Vercel API) showed Turbopack's `next/font/google` loader
failing with "next/font/google queries have exactly one entry": Google
Fonts had served its CSS with `fonts.gstatic.com/l/font?kit=…&skey=…` URLs,
a variant the loader can't parse — so whether a build passed depended on
Google's response at build time, not on the code. Fixed by self-hosting
Inter: `app/fonts/InterVariable-latin.woff2` (the same latin subset Google
served, from `@fontsource-variable/inter`, SIL OFL — `app/fonts/
Inter-LICENSE.txt` alongside) loaded with `next/font/local` in
`app/layout.tsx`, same `--font-inter` variable, so nothing else changed.
Builds no longer touch Google Fonts at all. Verified: `npm run build` clean,
and under `next start` the page loads the local woff2 (200), the font
registers as loaded (weights 100–900), and zero requests go to
`fonts.googleapis.com`/`fonts.gstatic.com`.

**Purchase amounts, purchase orders, adjustments, reports, receipts
(new features, no phase number).** Five asks in one: an amount on every
purchase line; purchase orders raised by the storekeeper and approved by
an admin, downloadable as a PDF in the hotel's own layout (the owner
supplied their existing PO PDF); one Reports section for every transaction
with a detailed receipt for each; admin stock adjustments (e.g. expired
stock) with reasons that hit the ledger; and redesigned, downloadable
receipts. Four decisions were asked and answered first — all recorded in
SPEC.md's new "Purchase amounts, purchase orders, stock adjustments,
Reports" section (amount = line total paid, stock valuation unchanged;
PO approval unlocks the PDF and goods are received later via Purchases;
adjustments both ways; one Reports section replacing three sidebar items).

Migrations `20261118090000_adjustment_enum.sql` (enum value alone — same
reason as OPENING) and `20261118090100_purchase_orders_adjustments.sql`,
applied to the live project through the Supabase Management API (this
session had no direct Postgres access; the API's `database/query` endpoint
runs the file, and the two versions were inserted into
`supabase_migrations.schema_migrations` by hand so `db push` stays in step).
Types regenerated from the API's `types/typescript` endpoint. Adds:
`purchase_orders`/`purchase_order_lines` (read-only RLS for ADMIN/AUDITOR/
STOREKEEPER, writes via the admin client), `save_purchase_order()`,
`post_stock_adjustment()`, `movements.amount`/`purchase_order_id`/
`adjustment_category`, an `ADJUSTMENT` branch in
`movement_department_shape`, `post_purchase_batch` re-created with amount
per line and an optional PO (old 5-arg overload dropped so calls can't be
ambiguous), `post_movement_reversal` now copying amount/category/supplier/
invoice onto the reversal (so a reversed purchase nets its amount out),
and four columns appended to `movements_detail` (amount, purchase_order_id,
adjustment_category, unit_cost).

App code: `lib/movements/labels.ts` (one label map for every movement type
+ adjustment categories); `lib/purchase-orders/` (actions + `format.ts`,
since a "use server" file may only export async functions);
`lib/adjustments/actions.ts`; `lib/receipts/actions.ts` (the one receipt
loader, role-scoped like each history screen); `lib/reports/actions.ts`
(overview + purchase grouping, plain aggregation in app code). Screens:
`/purchases` (rebuilt — amount per line, editable batch lines, `?po=`
receive mode), `/purchase-orders` (+ `new`, `[id]`, `[id]/edit`,
`[id]/pdf`), `/adjustments`, `/reports` (+ `purchases`, `adjustments`,
`purchase-orders`, `receipt`, `receipt/pdf`). Sidebar: Purchase orders
(with a pending-approval badge for admins, from `app/(app)/layout.tsx`),
Adjustments, and a Reports group; Movements/Sales history/Requisition
history moved under Reports (`NavItem.matches` keeps Reports highlighted
on those URLs, and `isShadowedByChild` now considers `matches` so
Requisitions doesn't also light up on `/requisitions/history`). The
movements CSV export gained `amount_paid` and `adjustment_reason` columns.
PDFs: `lib/pdf/PurchaseOrderDocument.tsx` (the owner's template — navy
rule, orange hotel name, red headings, zebra rows, pink total — its own
palette in `theme.ts`), `lib/pdf/ReceiptDocument.tsx` rewritten in dark
green; `DejaVuSans-Bold.ttf` added (same DejaVu release/licence) for real
bold; `public/logo-mark-white.png` is the logo inverted with sharp, since
react-pdf has no CSS invert.

Verified: (1) a single PL/pgSQL `DO` block against the live database that
exercised everything and then raised an exception on purpose so the whole
transaction rolled back (nothing persisted — confirmed 0 purchase orders
afterwards): add 5 / remove 2 moved a real product's closing 0→5→3, an
over-removal was refused with the expected message, reversing the removal
restored 5, editing a PO replaced its lines, receiving an unapproved PO
was refused, receiving an approved one marked it RECEIVED with the amount
stored, and the purchase's reversal carried the same amount. (2) The
purchase-order PDF rendered with the owner's 45 sample lines (via `tsx`
from a throwaway script) matched their template, subtotal ₦1,630,400.00,
headings repeating on page 2; the receipt PDF rendered likewise.
(3) A temporary, uncommitted preview route rendering the real components
with mocked data (`ReceiptView`, PO detail/list/form, Adjustments form +
list, Purchases receive mode, Reports overview) at 1440px and 390px: no
overflow, no console errors other than a duplicate-key warning caused by
the mock's identical links, fixed anyway. Not verified signed in against
real data — creating a throwaway live account is still blocked here.
`tsc`, `eslint .`, `npm run build` clean.

**Unstocked purchase items, PO pricing by the approver, receipt drawer
(follow-up, no phase number).** Five asks; the settled model is in SPEC.md's
"Unstocked purchase items, PO pricing, receipt drawer" subsection.
Migrations `20261118120000_unstocked_purchases_po_pricing.sql` (new
`purchase_unstocked_lines` table, read-only RLS for ADMIN/AUDITOR/
STOREKEEPER; `post_purchase_batch` writes a line without `product_id` there
instead of a movement; `purchase_order_lines.amount` nullable;
`save_purchase_order` accepts blank prices; new `approve_purchase_order()`
refusing unpriced lines) and `20261118120100_purchase_auto_assign_central.sql`
(`post_purchase_batch` assigns a purchased product to the central store
first, `on conflict do nothing`) — applied through the Management API and
recorded in `schema_migrations` by hand, same as the previous follow-up.

`/purchases` (`PurchaseBatchForm.tsx`, rewritten): lines are a
`stock | unstocked` union; the search dropdown offers every product
("New to the store" when the central store doesn't stock it yet) plus a
"Record "…" as an item not tracked in stock" option. `PurchaseLineInput`
in `lib/movements/actions.ts` is the same union. PO form gained an
`approver` mode (edit page, ADMIN on a PENDING order: "Save & approve");
the PO detail page shows "Not priced" lines and routes an admin to the edit
screen when any remain. Receipts: `ReceiptData.showPrices` (false for
requisitions — the loader nulls prices and both `ReceiptView` and the PDF
drop the columns); purchase receipts merge `purchase_unstocked_lines` rows
("Not stocked", free-text quantity). `components/receipt/ReceiptDrawer.tsx`
(provider mounted in `AppShell`, portalled to `body` so the print rule can
hide `<main>`) with `ReceiptLink`/`ReceiptRow` replaces plain links on
every receipt list; `parseReceiptParams` moved to `lib/receipts/params.ts`
so the drawer can share it. Reports overview/purchases count unstocked
amounts in "amount paid". `select option` colour fixed globally in
`app/globals.css`.

Verified: a rolled-back `DO` block against the live database (a product not
in the central store was auto-assigned and its central closing went 0→12;
an unstocked-only batch wrote one unstocked row and no movement; approving
an unpriced PO was refused, approved once priced; receiving it wrote its
unlinked lines as unstocked rows and set RECEIVED; nothing persisted). A
temporary preview route with a mocked action module (deleted afterward)
rendered the real `PurchaseBatchForm` and `ReceiptDrawer` at 1440/390px:
the unstocked-item panel, a purchase receipt with "Not stocked" lines, a
requisition receipt with no ₦ anywhere, no overflow, no console errors,
option text computed `rgb(15, 23, 18)`. Not verified signed in against real
data (throwaway live accounts are still blocked here). `tsc`, `eslint .`,
`npm run build` clean.

**Reverse unstocked purchase items (follow-up, no phase number).** Closes the
gap the previous entry left open. Migration
`20261118150000_unstocked_purchase_reversal.sql` (applied via the Management
API and recorded by hand, like the last two) adds `reversal_of_id`/`note` to
`purchase_unstocked_lines`, a partial unique index on `reversal_of_id`, and
`reverse_unstocked_purchase_line()`, which mirrors `post_movement_reversal`
(append a copy, never touch the original). `reverseUnstockedPurchaseLine()`
(`lib/movements/actions.ts`, ADMIN/STOREKEEPER) calls it.
`components/receipt/ReverseUnstockedLine.tsx` is the per-line button and
`ConfirmDialog`, shown when `ReceiptLine.canReverse` is set. The loader sets
it per role and per reversal state, looking up reversals separately because
one filed by another person sits on a different receipt. The drawer provides
`ReceiptReloadContext`, so the open receipt refreshes in place. Receipts
(screen and PDF) and both Reports aggregations net a reversal row as a
negative amount and one fewer not-stocked item. Verified with a rolled-back
`DO` block on the live database: reversal written with its reason, net
amount correct, original untouched, double reversal, reversal of a reversal
and blank reason all refused, nothing persisted. A temporary mocked preview
(deleted) showed the Reverse button, the Reversed/Reversal tags and the
dialog at 1440/390px with no overflow or console errors. `tsc`, `eslint .`
and `npm run build` are clean.


**Neutral quantity wording (follow-up, no phase number).** Not every
product is counted in bottles (goat meat, rice, diesel…), so the word
"bottles" is gone from every screen, receipt and PDF. Labels now read
"Quantity" / "Qty", and a number with a noun reads "N units" — Sales entry,
Purchases, Requisitions, Adjustments, Movements detail, the Reports
overview/Purchases/Adjustments pages, `ReceiptView` and
`lib/pdf/ReceiptDocument.tsx`, plus the matching validation messages in
`lib/adjustments/actions.ts`. The `totalBottles` variables are renamed to
`totalQty`. Wording only: no data, schema or calculation changed.
`grep -ri bottle app components lib` comes back empty apart from the
generated database types. `tsc`, `eslint .` and `npm run build` are clean.

**Edit approved purchase orders (follow-up, no phase number).** Approved POs
were locked; they can now be edited until received (SPEC.md, "Editing
approved purchase orders"). Migration
`20261123090000_edit_approved_purchase_orders.sql` (applied through the
Management API and recorded by hand, like the previous ones) adds
`purchase_orders.amended_by`/`amended_at` and redefines
`save_purchase_order()`:
- An ADMIN editing an APPROVED order keeps it approved, stamps the
  amendment, and raises (rolling back the whole save) if any line is left
  unpriced.
- Any other editor of an APPROVED order resets it to PENDING and clears the
  approval.
- RECEIVED is refused.

App side: the PO detail page's `canEdit` is now "not RECEIVED and not
AUDITOR"; the APPROVED actions panel gained "Edit order"; the timeline shows
"Edited after approval". The edit page passes a new `keepsApproval` prop to
`PurchaseOrderForm` (button reads "Save changes", prices required). A
storekeeper editing an approved order sees that saving sends it back for
approval.

Verified with a rolled-back `DO` block on the live database:
- An admin adding a line to an approved order kept it APPROVED, the
  amendment was stamped, and the total updated.
- An admin save with a blank price was refused, with the lines left
  untouched.
- A storekeeper's edit reset the order to PENDING with the approval cleared.
- Editing a RECEIVED order was refused.
- Nothing persisted.

Screens were not screenshotted (wording and button changes only).
`tsc`, `eslint .` and `npm run build` are clean.

**"An unexpected response was received from the server" on saving a PO (bug
fix, no phase number).** Reported while saving a 76-line approved PO. The
save never reached the database: the row still held the previous edit. Vercel
logs were out of reach (the API token had lost access to the scope).
Reproduced locally instead.

`middleware.ts` redirected *every* request without a session to `/login`,
including Server Action POSTs. A form save whose session had lapsed, or
whose middleware `getUser()` call briefly failed, got the login page's HTML
back in place of an action response. Next surfaces that as "An unexpected
response was received from the server." A signed-out action POST against a
local production build returned `307 → /login`.

Fixes:
- The middleware no longer redirects requests carrying the `next-action`
  header. Every action already re-checks the session itself, and the cookie
  refresh still runs.
- `savePurchaseOrder` now returns `{ error }` instead of throwing. Production
  builds replace a thrown action's message with a generic one, so its own
  validation messages were unreadable too. It checks the session first and
  says plainly when the user has been signed out, rather than letting
  `getCurrentProfile` redirect, which would navigate away and discard the
  typed lines.
- `PurchaseOrderForm` shows that message, or a "couldn't reach the server"
  one for a network failure, and keeps every line on screen to retry.

Verified against a local `next start`: the same signed-out POST now returns
`200 text/x-component` with the readable error, and the pre-fix build
returned the `307`. `tsc`, `eslint .` and `npm run build` are clean.

**Instant search everywhere + purchase-order price suggestions (new
features, no phase number).** Product search felt slow. Every picker called
a server action per keystroke after a 250 ms debounce, then made two or
three database round trips (~600–700 ms each time). The settled model is in
SPEC.md's "Instant product search and purchase-order price suggestions".

New modules:
- `lib/search/fuzzy.ts` — a typo- and abbreviation-tolerant ranker, pure
  and dependency-free. Checked with `tsx`: Garru→Garri, hiniken→Heineken,
  barcadi→Bacardi, "smirnof dbl"→Smirnoff Double Black. About 1.5 ms per
  keystroke over 1,000 products.
- `lib/search/useInstantSearch.ts` — the same return shape as the deleted
  `lib/useDebouncedSearch.ts`, so each form swapped one hook call.
- `lib/search/useServerContext.ts` — a session-cached per-screen loader.
  It refreshes on focus, when older than its maximum age on reuse, and on
  `refresh()` after a posting.
- `lib/catalogue/` — `getProductCatalogue()` plus `useProductCatalogue()`,
  cached in memory and `localStorage`.
- `lib/balances.ts` — `getAllBalances()`, which pages
  `get_department_balance` past PostgREST's 1,000-row cap.

The per-keystroke actions (`searchProductsForPurchase`, `…ForRequisition`,
`…ForSale`, `…ForAdjustment`, `searchUnassignedProducts`) are replaced by
loaders:
- `getCentralStockContext(day)`
- `getRequisitionContext(dest, day)`
- `getAdjustmentContext(dept, day)`
- `getSalesContext`, which now also returns `existingSales`. The sales form
  re-reads it after posting and on focus, so "already posted" stays
  current.

The result types are unchanged and built in the browser from catalogue plus
context. Server-side stock re-checks on posting are unchanged.

Price suggestions use `getPurchasePriceHistory()`
(`lib/purchase-orders/actions.ts`, ADMIN/STOREKEEPER). It reads the last
365 days of priced PO lines (not REJECTED), non-reversed PURCHASE movements
and non-reversed unstocked lines, newest first. `PurchaseOrderForm` groups
them by normalized name (up to three distinct quantity/price pairs each),
fuzzy-matches the line being typed, and shows up to 3 items × 2 recent
prices as tappable cards above the stock-product matches. The dropdown now
opens on typing only, not on focus, so tabbing through a long order doesn't
pop it on every line.

Verified:
- **Queries:** every new query builder ran read-only against live data with
  the service key. Catalogue 368 rows / ~0.5 s, central balances 368 /
  ~0.7 s, PO lines 121, purchases 23, unstocked 45, all error-free. Each runs
  once per screen visit rather than per keystroke.
- **Preview:** a temporary mocked preview of the real `PurchaseOrderForm`
  (deleted afterwards), run with Playwright. At 1440 px and 390 px, typing
  "Garru" showed the Garri cards within ~60–120 ms of starting to type.
  Tapping one filled "Garri", "2 bags" and 24000, and "smirnof dbl" found
  Smirnoff Double Black. No overflow and no console errors.
- **Not verified:** the other forms signed in against real data, since the
  throwaway-account limitation still stands. They share the same hook and
  loaders.

`tsc`, `eslint .` and `npm run build` are clean.
