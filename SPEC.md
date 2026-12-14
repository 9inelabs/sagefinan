# Sagefinan — Specification

A daily stock audit app for a hotel, replacing a paper process. An auditor
physically counts stock in each department every morning and compares it
against what the records say it should be. Responsive web app (Android,
iPhone, Windows desktop) from one codebase, installable as a PWA, requires an
internet connection (no offline data strategy).

The authoritative design reference is [`design/ui-draft.html`](design/ui-draft.html) —
a clickable static prototype. When in doubt about layout, spacing, colour, or
copy, match that file, not this document's prose.

## Core accounting rule

Every department has a running balance per product, always in **bottles** as
the single unit throughout the system (even for products that aren't
literally bottles — bottles is the system's unit of account).

- **Central store**: closing = opening + purchases − requisitions out
- **All other departments**: closing = opening + requisitions in − sales

## Movements are the single source of truth

There is no stored "current quantity" column anywhere. Stock levels are always
computed by summing movement records up to a business day. Four types:

- `PURCHASE` — supplier into central store (`to_department_id` = central store, `from_department_id` = null)
- `OPENING` (phase 6-and-a-half — see "Opening balances" below) — a starting
  quantity into **any** department, including the central store
  (`to_department_id` = that department, `from_department_id` = null,
  same one-sided shape as `PURCHASE` but with no central-store restriction)
- `REQUISITION` — central store to another department, **one record carrying
  both sides** (`from_department_id` and `to_department_id` both set) — never
  two separate records, so the two sides cannot drift apart
- `SALE` — out of a department (`from_department_id` set, `to_department_id` = null)

The generic rule that makes one balance function correct for every department
without branching on `is_central_store`: `to_department_id` is only ever set
for the side that *receives* stock, `from_department_id` only for the side
that *gives up* stock. So "inbound" = sum where `to_department_id` = this
department, "outbound" = sum where `from_department_id` = this department —
for the central store that's purchases/requisitions-out, for everyone else
it's requisitions-in/sales, automatically.

## Business day

Every movement carries a `business_day` date, separate from its creation
timestamp (`created_at`). Counts are always computed "as at close of business
on date X", never "as of right now". A requisition entered at 7:50am today
must not affect a count that is as-at yesterday's close. `business_day`
defaults to today but is an explicit, user-set field.

## Roles

One role per user (`profiles.role`):

- `ADMIN` — users, departments, products
- `STOREKEEPER` — purchases and requisitions (scoped to their department, in
  practice the central store)
- `DEPARTMENT_USER` — sales for their assigned department
- `AUDITOR` — counts, variances, reconciliation

Auditor and admin see all departments; storekeeper and department_user see
only their own — enforced by a `department_id` on their profile that's
required for those two roles (`profiles_department_required_for_scoped_roles`
check constraint) and null for admin/auditor.

## Scale

~1,000 products across ~8 departments, each stocking 50–150 products. Central
store is a department flagged `is_central_store` (at most one such department,
enforced by a partial unique index).

## Stack

- Next.js 15 (App Router), TypeScript, Tailwind CSS v4
- Supabase: Postgres, Auth, Storage
- Plain SQL migrations in `supabase/migrations/` — no ORM (Prisma etc.)
- Types generated with `supabase gen types typescript --linked`
- Deploy target: Vercel (later phase)

## Data access pattern

All real database access happens server-side in Next.js Server Actions using
the **service role key** (`lib/supabase/admin.ts`), with explicit role and
permission checks written in application code before every privileged
operation. RLS is enabled on every table with restrictive policies as defence
in depth, in case the anon/authenticated key is ever used directly. The
browser only ever receives the anon key (via `lib/supabase/client.ts`), used
for auth/session only.

## Schema (supabase/migrations/20260721121600_initial_schema.sql)

- `profiles` — id (= auth.users id), full_name, role, department_id (nullable
  for admin/auditor, required for storekeeper/department_user), is_active
- `departments` — id, name (unique), is_central_store (at most one true),
  is_active
- `products` — id, code (unique), name, unit_cost, is_active
- `product_assignments` — department_id, product_id, shelf_order (unique on
  the pair) — shelf_order is what makes counting fast: the list appears in
  the order you physically walk the store
- `movements` — id, business_day, type, product_id, from_department_id
  (nullable), to_department_id (nullable), quantity (> 0), note, created_by,
  received_by (nullable), created_at. Immutable: no UPDATE/DELETE RLS policy
  exists for anyone. `movement_department_shape` check constraint enforces
  the requisition two-sided null-ness rule; the `validate_movement` trigger
  additionally enforces which side must be the central store (a CHECK
  constraint can't look up another table's `is_central_store` flag).
- `count_sessions` — id, department_id, as_at_date, counted_by, status
  (`DRAFT`/`COMPLETED`/`LOCKED`), created_at, updated_at (phase 5 — bumped by
  autosave and by finishing, a reload-proof "draft saved" timestamp),
  locked_at, finished_at/finished_by (phase 6), locked_by (phase 6), unique
  on (department_id, as_at_date)
- `count_lines` — id, count_session_id, product_id, expected_qty,
  physical_qty (nullable), ledger_qty (nullable), variance (generated column
  = physical_qty − expected_qty, **not** vs. ledger_qty — see below),
  reason_code_id (nullable FK → reason_codes, phase 6), note, reason_set_by/
  reason_set_at (phase 6), plus an independent set for the "book differs"
  case: book_diff_reason_code_id, book_diff_note, book_diff_reason_set_by/at
  (phase 6 — see "Reason codes" and "Locking" below)
- `reason_codes` (phase 6) — id, code, label, applies_to
  (`VARIANCE`/`BOOK_DIFF`/`BOTH`), requires_note, is_active, created_at — a
  managed lookup, not free text; see "Reason codes" below
- `adjustments` — id, count_line_id, previous_qty, new_qty, reason,
  created_by, created_at — records every correction to a count line, both
  before a session locks (phase 5, overwrites `physical_qty` alongside the
  insert) and after (phase 6, append-only — see "Post-lock adjustments"
  below); figures are never overwritten in place once locked

**Why variance is physical vs. expected, not physical vs. ledger:** `expected_qty`
is the book figure captured at count time and deliberately hidden from the
auditor while they count (see the prototype's count screen note) — that's
what stops the book figure nudging the physical count. `ledger_qty` may be
recomputed later and can differ from `expected_qty` purely because a
movement posted late (a posting-timing issue, not a physical loss) — the
prototype's Eva Water example: count matches `expected_qty` exactly, but
`ledger_qty` differs, meaning zero variance even though the book was wrong.

Indexes: `movements(business_day)`, `movements(product_id, business_day)`,
`movements(from_department_id)`, `movements(to_department_id)`, plus FK
indexes on `profiles.department_id`, `product_assignments.product_id`,
`count_sessions.department_id`, `count_lines.count_session_id`,
`count_lines.product_id`, `adjustments.count_line_id`.

Enums: `user_role`, `movement_type`, `session_status`. `reason_code` (phase 1)
was retired in phase 6 — see "Reason codes" below.

## Balance function (supabase/migrations/20260721121900_balance_function.sql)

`get_department_balance(p_department_id uuid, p_as_at_date date, p_product_ids
uuid[] default null)` returns one row per product assigned to the
department: `opening_qty`, `received_qty`, `issued_qty`, `closing_qty`, and
the same four as `_value` (× `unit_cost`). This is the single function that
powers the stock ledger, the sales screen, and the count comparison —
nowhere else recomputes a balance. It includes products with zero movements
(left-joined from `product_assignments`). Decision: currency valuation is
computed now (phase 1), not deferred, since the prototype's dashboard/
ledger screens display it.

`p_product_ids` (added alongside the search-performance work below) is
optional and defaults to null, meaning every product assigned to the
department — every caller from phase 1 through opening balances passes
only the first two arguments and is unaffected. When supplied, computation
and the returned rows are restricted to just those products — used by
Purchases/Requisitions/Sales product search so a balance figure is never
computed for the whole department just to show ~20 search results.

## Search performance (Purchases/Requisitions/Sales product search)

Diagnosed against the real catalogue before changing anything: at ~300
products, an unindexed `ilike '%term%'` scan executes in under 1ms — not
the bottleneck, though a `pg_trgm` GIN index was added on `products.code`
and `products.name` regardless, since a leading-wildcard `ilike` can never
use a plain btree index and this will matter once the catalogue approaches
the ~1,000-product scale this spec targets. The measured cause was two
things compounding: no debounce (a search fired on every keystroke), and
each search call making 2-4 **sequential** database round trips — including
a `get_department_balance` call scoped to the *entire department* rather
than the handful of matched products. Fixed by: a 250ms debounce
(`lib/useDebouncedSearch.ts`, shared across all three forms) with a
"Searching…" indicator; running the independent round trips concurrently
via `Promise.all` instead of one after another; and passing the matched
product ids into `get_department_balance`'s new optional filter so the
balance call only computes what's actually shown. Case-insensitive
matching on both `code` and `name` was already correct and unchanged.

## Loading & navigation feedback

Every route under `app/(app)` gives immediate visual feedback on navigation —
no silent gap between tap and page swap. Three independent mechanisms, all
under `AppShell`/`Sidebar`/`PageShell` so a new route gets this for free by
following the existing `PageShell` pattern; the only thing a new screen must
add itself is its own `loading.tsx`.

- **Top progress bar** — `nextjs-toploader` (the one dependency this pattern
  added; chosen over hand-rolling a click-listener + patched-history-API
  version of the same thing, since the App Router has no built-in global
  route-change event to hook — see the library's own README for why that
  approach is what every App-Router top-bar implementation converges on),
  mounted once in `app/layout.tsx`, coloured `var(--graphite)`, 3px, no spinner.
  Starts the instant a link is clicked or `router.push` fires, completes when
  the new route's content is ready — independent of whether that route has a
  `loading.tsx`.
- **`loading.tsx` per route segment** — every folder under `app/(app)` with a
  `page.tsx` has a sibling `loading.tsx` built from the shared primitives in
  `components/ui/Skeleton.tsx` (`SkeletonPage`, `SkeletonPageHeader`,
  `SkeletonTable`, `SkeletonStatRow`, `SkeletonListRows`, `SkeletonFormCard`,
  `SkeletonSpinner`, `SkeletonBlock`). `SkeletonPage`/`SkeletonPageHeader`
  mirror `PageShell`'s own header/body chrome exactly (same padding, same
  max-width) so swapping skeleton → real content never shifts layout. Table/
  list screens compose `SkeletonTable`/`SkeletonListRows` sized to the real
  page's column/row count; forms and batch-entry screens use
  `SkeletonFormCard`; the lightest screens (pickers) use `SkeletonSpinner`.
  **New screens**: add a `loading.tsx` next to the new `page.tsx`, pick
  whichever primitive matches the real layout shape, and pass roughly the
  real column/row/action count — exact fidelity isn't required, just the
  general shape, so the swap doesn't jump.
- **No-flicker delay** — `.skeleton-in` (`app/globals.css`) is a 160ms
  fade-in with a 120ms `animation-delay` and `animation-fill-mode: backwards`,
  so a skeleton stays at `opacity: 0` — present in the DOM but invisible —
  for the first 120ms of any navigation. A load that resolves before that
  never visibly shows a skeleton at all; nothing conditional or JS-timed is
  needed, it's a property of the CSS itself. `SkeletonPage` wraps every
  `loading.tsx`'s content in this class already; a bespoke `loading.tsx` that
  doesn't use `SkeletonPage` should wrap its own root in `SkeletonIn`.
- **Instant sidebar active state** — `components/app-shell/Sidebar.tsx` tracks
  the just-clicked `href` in local state and highlights it immediately, before
  `usePathname()` catches up (which can lag a slow data fetch by seconds);
  the pending highlight self-clears via a `useEffect` keyed on `pathname` once
  the route actually lands.

## Design tokens (app/globals.css)

Originally extracted from `design/ui-draft.html`; superseded first by the
premium redesign and then by the **dark + green redesign** (see CLAUDE.md's
follow-ups). `design/ui-draft.html` is now a historical reference only, for
everything except `/login`. The dashboard (`app/(app)/_dashboard/`) is the
reference implementation of the current system.

- **Frame and canvas**: the app shell is a near-black, faintly green frame
  (`--frame #0A100C`, `--frame-2`/`--frame-3` for raised dark surfaces, the
  `.app-frame` class for the glow); every page renders inside one rounded
  (`--radius-panel: 24px`), independently scrolling canvas panel
  (`--canvas #F2F4F1`) inset into that frame.
- **Ink** `#0F1712` for body text and headings.
- **Brand green** — the one accent family: `--brand #17803F` (readable
  accent: links, focus outlines, positive figures — ≥4.5:1 on white),
  `--brand-bright #3CC15F` (marks and fills only: chart bars, badges, the
  active nav icon, the top loader — never body text on white),
  `--brand-soft`/`--brand-soft-2` (tinted surfaces and pills). This
  replaced the Graphite accent app-wide via one token rename (`graphite` →
  `brand`), same mechanism as the earlier Teal → Graphite change.
- **Primary buttons are dark Ink** (`Btn` variants `acc`/`pri`), not green —
  green is for highlights, not button fills. Secondary buttons are white.
- Green-tinted neutrals: `#F7F8F6` `#EEF1ED` `#E4E8E3` `#9AA49D` `#5F6A63`.
- Semantic colours — **used only on variances and flags**: red `#C4302B`
  (short; `--red-on-dark` for the same on dark surfaces), green `#17803F`
  (excess), amber `#B86E12` (warning/override), each with a `-soft`
  background used by `Tag` pills.
- Font: Inter, weights 400 and 500 only — **never 600/700**. This is a review
  convention, not build-enforced.
- Compact type scale **11.5/13/15/18/22** on text-xs/sm/base/xl/2xl (body
  13px; table cells 12.5px; page titles 26px desktop / 22px phone).
- Tabular numerals (`tabular-nums`) on every quantity and currency figure.
- Radii: `--radius: 10px` for buttons/inputs/selects, `--radius-sm: 7px` for
  tags/pills, `--radius-premium: 18px` for cards and stat tiles.
- Surfaces (`Card`'s `variant`): `premium` (white, soft shadow — the
  default), `dark` (`.surface-dark`, e.g. the dashboard's Movements today),
  `tint` (`.surface-tint`, the green summary card), and the legacy flat
  `default`. `Stat` adds `hero` (`.surface-hero`, dark and slightly tilted on
  desktop) plus optional `bars` (a tiny per-department bar strip), `icon`
  and `footer`.
- Tables: header cells are small sentence-case grey labels with no fill and
  a single hairline under them (no uppercase); rows are separated by
  hairlines.
- App shell (`components/app-shell/`): a **dark sidebar** — brand at the
  top, a business-day card, a "Jump to…" box that filters the nav (⌘K/Ctrl+K
  focuses it, Enter opens the first match), role-filtered nav groups with
  one `lucide-react` icon each (the active item's icon sits on a bright-green
  square), unread badges in bright green, and the signed-in user with
  sign-out at the bottom. On phones (<900px) a dark top bar (menu, brand,
  messages shortcut) replaces it and the sidebar opens as a drawer.
  `PageShell` renders each page's title/subtitle/actions inside the canvas
  (not sticky); actions wrap under the title on narrow screens.

- **Loading feedback**: `components/ui/Spinner.tsx` — a gradient ring
  spinner (`.spinner`, conic gradient into brand-bright), a floating
  "Loading…" pill (`LoadingPill`) and `LoadingBlock`. The pill shows during
  every navigation (driven by `nextjs-toploader`'s `nprogress-busy` class on
  `<html>`; client components navigate with `useRouter` from
  `nextjs-toploader/app` so filter changes count too) and on every
  `loading.tsx` skeleton. `Btn` shows the spinner automatically when its
  label is a pending string ending in "…" (or with `loading`); product
  searches show it in the search field.
- **Hover**: rows, list items and quiet buttons hover to a light-green wash
  (`bg-brand-hover`), never grey.
- **Width**: pages fill the canvas — `PageShell` has no max width.
- **Motion**: `.animate-rise` / `.animate-pop` / `.animate-check-pop` — one
  long, soft ease-out curve for anything that enters or confirms; disabled
  under `prefers-reduced-motion`. Sales entry is the reference screen.

## Login route visual treatment (deliberate exception to the design system above)

`/login` (`app/login/page.tsx`) does **not** use the ink/graphite/6px-radius/
hairline-border system described above. This was an explicit, one-off request
to give the login screen a softer, more welcoming look; every authenticated
screen keeps the dense system exactly as documented. Do not let any of the
following leak past login — it's implemented entirely with inline Tailwind
arbitrary values scoped to `app/login/page.tsx` and `app/login/SubmitButton.tsx`,
with nothing added to `app/globals.css`'s shared theme tokens, specifically so
it can't leak.

- Plain white page (`bg-white`), no card, no border, no shadow — the form
  floats centred both axes (`min-h-screen flex items-center justify-center`)
- Form column: `max-w-[480px]`, `w-full`, `px-6` (24px) — this is the single
  width constraint everything else sits inside; nothing in this tree has its
  own competing max-width
- Logo mark (`public/logo-mark.png`, cropped from the provided `logo.svg` —
  see below): fixed `64px`×`64px` below 480px, `72px`×`72px` from 480px up
  (`object-contain`, `shrink-0` — explicit pixel sizes at both breakpoints,
  never viewport-relative), `mb-6` (24px) below it
- Wordmark "sagefinan": `32px`/`40px` (mobile/≥480px), weight 700, `#111827`,
  `leading-[1.1]`, `mb-2` (8px) below it — the only place in the app that
  uses weight 700; the 400/500-only rule is for the authenticated app
- Subtitle "Stock Database for De-Moon Hotel": `18px`/`22px`, weight 600,
  colour `#5C7A5E` (sage green, used **only** on this route — **visually
  estimated from the reference screenshot, not pixel-sampled**, since the
  image arrived inline in chat with no accessible file path to sample
  programmatically; if you have the original mockup/Figma file, give Claude
  an exact hex and it'll swap this one constant), `mb-10` (40px) below it —
  this route now uses both 600 and 700, the two weights the rest of the app
  never touches
- Inputs: `bg-[#F2F2F2]`, `border-0`, `h-[64px]`, `rounded-[32px]` (exactly
  half the height — a true stadium shape), `px-[28px]` (symmetric), text
  `17px`, placeholder `#9CA3AF`, 16px gap between the two (`mb-4` on the
  first), placeholder-only with visually-hidden real `<label>`s (`sr-only` —
  clipped, not `display:none`, so screen readers still get them), focus
  `ring-2 ring-[#5C7A5E]` with `outline-none` (box-shadow–based ring, so
  focus causes no layout shift)
- Primary button: same `h-[64px]`/`rounded-[32px]`, `bg-[#2B2B2B]`, white
  text at `18px` weight 700, `mt-6` (24px) above it, label "Continue" →
  "Signing in…" while pending (`useFormStatus` in `SubmitButton.tsx`)
- Auth error: `text-[#B42318]`, plain wording ("Incorrect email or
  password."), shown between the inputs and the button — the one place red
  appears outside a variance, by explicit request
- Footer line "This area is monitored by the Auditor.": `12px`, `#111827`,
  `mt-3` (12px) above it
- Responsive: only the two breakpoint jumps above (logo/wordmark/subtitle)
  change size; the column's own width is the only viewport-relative thing —
  test 380/768/1440px, no horizontal overflow at any of them

**Logo asset pipeline**: the user supplied `public/logo.png` (flat, wordmark
baked in) and `public/logo.svg` (vector lockup, mark + wordmark as separate
paths, with the mark itself embedded as a raster inside a `<pattern>`). The
mark was extracted from that embedded raster (highest-resolution source
available), cropped to its true ink bounding box, and re-exported as
`public/logo-mark.png` (mark only, transparent background, ~400px wide,
optimized) — this is what's used everywhere in the app (login, sidebar, PWA
icons), not the flat lockup files, which are left untouched as the user's
originals. The mark itself renders as solid black on transparent — on the
Ink (`#111827`) sidebar it's shown with a CSS `invert` filter (`className="invert"`
in `components/app-shell/Sidebar.tsx`) rather than a dedicated dark-mode
export, since the mark is a flat single colour and inverts to clean white
with no artifacts. If a dedicated reversed/white logo export becomes
available, swap it in directly and drop the filter.

**PWA icons** (`public/icons/`) were regenerated from the same mark: white
background, mark centred at ~62% of canvas width (56% for maskable, to sit
safely inside the ~80% safe zone) — `icon-192.png`, `icon-512.png`,
`icon-maskable-512.png`, `apple-touch-icon.png` (180×180), plus
`app/favicon.ico` (16/32/48 multi-size, PNG-in-ICO). Generated via a one-off
script using `sharp` (added as a devDependency for this — image decode/resize
isn't something worth hand-rolling, see CLAUDE.md).

## Responsive rules

- Mobile-first; sidebar collapses to a slide-out drawer behind a menu button
  under 900px (`min-[900px]:` Tailwind breakpoint used throughout, not a
  default Tailwind breakpoint name)
- Dense data tables reflow into stacked cards on mobile, except the stock
  ledger which may scroll horizontally with the product column pinned
  (phase 7)
- Table rows 36px on desktop; any control used while counting has a minimum
  48px touch target
- Quantity inputs use `inputmode="numeric"`
- Test at 380px, 768px, 1440px

## Roles → navigation (lib/nav.ts)

| Nav item | Roles |
|---|---|
| Dashboard, Take stock, Compare stock, Sessions (phase 5), Reconcile, History | ADMIN, AUDITOR |
| Stock ledger | ADMIN, AUDITOR, STOREKEEPER, DEPARTMENT_USER |
| Purchases (phase 3), Purchase orders, Requisitions | ADMIN, STOREKEEPER |
| Sales entry (phase 4) | ADMIN, STOREKEEPER, DEPARTMENT_USER |
| Adjustments | ADMIN |
| Reports (houses Sales history, Requisition history, Movements and the new purchase/adjustment/PO reports — tabs filtered per role) | ADMIN, AUDITOR, STOREKEEPER, DEPARTMENT_USER |
| Departments, Products, Users ("Administration" group, phase 2) | ADMIN |

Sales history, Requisition history and Movements are no longer sidebar
items: they keep their URLs and live under Reports (its tab bar,
`components/reports/ReportsNav.tsx`, is rendered at the top of each), and
the Reports nav item highlights for them via `NavItem.matches`.

DEPARTMENT_USER has no access to Movements at all (follow-up, see
CLAUDE.md) — nav item hidden, the page and detail route both show
`AccessDenied`, and the underlying `listMovements`/`listMovementsForExport`/
`getMovementDetail` actions reject the role directly so a direct URL or
API call can't reach it either. STOREKEEPER's view is scoped to movements
touching their own `department_id` (mirrors the `movements_select` RLS
policy); ADMIN/AUDITOR see every movement.

## Reversal model (phase 3)

Movements are never updated or deleted once posted (see "Movements are the
single source of truth" above and CLAUDE.md's Conventions). To correct one,
post a **reversal**: a new movement row with the same `type`, `product_id`,
`from_department_id` and `to_department_id` as the movement it reverses —
deliberately *not* a flipped direction, since that would fight
`validate_movement`'s "requisitions only ever run central → non-central"
rule — tagged `reversal_of_movement_id`, carrying a mandatory reason (stored
in `note`) and the **original movement's `business_day`**, not today's, so
historical balances stay correct.

`get_department_balance()` nets a reversal's quantity as **negative** in
whichever inbound/outbound branch its original counted in, so a reversal
exactly cancels its original at the original's business day, on both sides
at once for a REQUISITION. There is no `reversed_by_movement_id` column —
storing one would mean updating the original row, which movements never do.
Instead, "was this movement reversed, and by what" is derived by looking for
a row whose `reversal_of_movement_id` points back at it (the
`movements_detail` view computes this as `reversed_by_movement_id`). A
movement that is itself a reversal cannot be reversed (reverse the original
instead); a movement that has already been reversed cannot be reversed
again — both enforced in `post_movement_reversal()`.

## Business-day locking (phase 3)

If a department has a count session with status `LOCKED` whose `as_at_date`
is on or after a movement's `business_day`, no new movement — purchase,
requisition, reversal, or (from phase 4) sale — may be posted touching that
department on that business day. Enforced by a single trigger,
`check_business_day_lock()`, on every insert to `movements`, so the rule
lives in one place rather than being re-implemented per posting action. The
error names the department and the locked date and says to post on a later
business day instead.

Non-admins hitting an Administration route directly (not through the sidebar,
which already hides these) see an explicit "you don't have access to this
page" screen (`components/AccessDenied.tsx`), never a crash or a silent
redirect — see CLAUDE.md's Conventions section.

Storekeeper/department_user's home page ("/") is a minimal placeholder
shortcutting to their one relevant action page, since the full audit
dashboard doesn't apply to them — decided in phase 1 as a reasonable reading
of "placeholder home page" given the dashboard build-out below.

## Opening balances (brought forward from the phase 8 plan)

Before real counting begins, each department needs a starting quantity per
product — what's physically on the shelf, as at a chosen date. This is
separate from the product catalogue import (phase 2), which carries no
quantities at all.

**Movement type, not a flag**: opening stock is `OPENING`, a fourth
`movement_type` value, not a specially-flagged `PURCHASE`. Reusing
`PURCHASE` would be wrong twice over — `validate_movement` restricts it to
the central store, and a real purchase has a supplier, which an opening
snapshot doesn't. `OPENING` is one-sided like `PURCHASE`
(`from_department_id` null, `to_department_id` = the department) but valid
for **any** department, central store included — `validate_movement` has
no restriction on it. This keeps opening stock identifiable and reportable
on its own terms (its own filter/CSV row on `/movements`) while getting
immutability, reversal and business-day locking for free, exactly as every
other movement type does.

**Balance function**: `get_department_balance()` folds `OPENING` movements
into `opening_qty` for every date **on or after** their own `business_day`
— never into `received_qty`, unlike every other inbound type (which counts
toward opening only for strictly-earlier dates, and toward received on the
exact day). This is what makes the opening date itself show the entered
figure as the *opening* balance, not as a same-day receipt — both opening
and closing read exactly what was entered, as at that date. A reversal of
an `OPENING` movement shares its type, so it gets the same treatment
automatically. No branching on `is_central_store` is needed here either —
the same generic to/from-department-id convention this function has always
used covers the central store for free.

**Duplicates**: at most one *live* `OPENING` movement per (department,
product) — "live" meaning neither itself a reversal nor yet reversed.
Replacing one reuses the existing reversal mechanism (`post_movement_reversal`)
to cancel the old entry, then inserts the new one, both inside
`post_opening_balances()`'s single transaction — never two live entries
stacked for the same department+product. A quantity of 0 follows the
zero-sales convention from phase 4: `movements.quantity` can't store a 0
row, so none is written; a replace-with-0 reverses the old entry and writes
no replacement, leaving the product reading 0 (indistinguishable
afterwards from "never set" — an accepted consequence, same as zero-sales).

**Two entry points**, both admin-only:

- **On-screen form** (`/opening-balances`) — pick a department (including
  the central store, like Take Stock's picker), an as-at date, then a
  shelf-ordered product list prefilled with each product's current opening
  quantity. Products with none show "Not set", with a running count of how
  many remain. Only changed rows are submitted; leaving a prefilled value
  untouched is how "skip" is expressed, changing it is how "replace" is
  expressed — a single confirmation names the replace count before saving.
- **CSV import** (`/opening-balances/import`), format `department, code,
  name, opening_qty, as_at_date` — dry-run preview (create / already-set /
  no-op counts, every rejected row with its reason) before a single-
  transaction commit, same shape as the phase-2 product importer.
  Validates: department exists, product exists and is assigned to that
  department, quantity is a non-negative integer, date is valid, and the
  department has no `LOCKED` session covering that date (a friendly
  preview-time echo of what the business-day-lock trigger would reject
  regardless). Rows already carrying a live opening balance are flagged;
  whether to replace them is one checkbox for the whole file, not a
  per-row prompt — impractical for a file that can carry hundreds of rows.
  Template: `public/templates/opening-balance-import-template.csv`. Export
  (`/opening-balances/export`) lists every current live opening balance.

## Blind counting (phase 5)

While a count session is `DRAFT`, the expected quantity must not be visible
anywhere — not on screen, not in the page source, not in any network
response, not in client-side state. This is a hard requirement, not a
preference: a counter who can see the expected figure will unconsciously
drift towards it, and counting blind is the entire reason the physical
figure is worth anything.

Enforced structurally, not by convention: `getCountLinesForCounting` and
`saveCountEntries` (`lib/counts/actions.ts`) — the only two functions the
take-stock screen ever calls — select an explicit column list that omits
`expected_qty` entirely, so it is never fetched by that code path in the
first place. `expected_qty` is computed and frozen only inside
`finish_count_session` (see below), and the only function anywhere in the
codebase that ever reads it back out is `getCompareData`, which refuses to
run until a session is `COMPLETED` or `LOCKED`. There is no "hide it in the
UI" step to forget, because the value is structurally absent from the
DRAFT-time response.

`getCountLinesForCounting` does also select `count_lines.is_auto_filled` —
safe, since it's a boolean ("was this carried forward instead of counted"),
not the hidden figure itself. It's always `false` for every line while a
session is `DRAFT` (nothing has been carried forward yet), so this changes
nothing about blind counting; it only lets the take-stock screen show
"Carried forward" once the session is finished and the real figure is safe
to reveal — see "Carry-forward blanks" below.

## Frozen expected quantity (phase 5)

`expected_qty` is computed once, at the moment a count is finished
(`finish_count_session`), from `get_department_balance(department_id,
as_at_date)` — `expected_qty = closing_qty`, with no branching on
`is_central_store` needed, since that function's inbound/outbound convention
already generalizes "opening + purchases − requisitions out" (central store)
and "opening + requisitions in − sales" (everyone else) into one closing
figure. It is written exactly once and never recomputed: if a movement is
posted later against that department on that business day (a late purchase,
a backdated requisition), the balance function's *live* answer for that date
changes, but the count session's stored `expected_qty` — and therefore its
variance report — does not. A count taken this morning must keep meaning
what it meant this morning, even if the books catch up later in the day.

## Carry-forward blanks (follow-up, no phase number)

Finishing a count with products still uncounted no longer zero-fills them.
Each blank is recorded at its own `expected_qty` for the same as-at date —
the same `get_department_balance` closing figure the very next statement
already computes to freeze `expected_qty` — so an uncounted product tallies
(reads as no variance) instead of showing as entirely missing. This
replaced zero-fill outright; there is no remaining "record as zero" choice.

`count_lines.is_auto_filled` marks exactly which lines were carried forward
rather than physically counted, so this is never confused with a real,
verified count (this app's whole point is a demonstrable figure, not an
assumed one):

- Take Stock shows "Not counted — carried forward" under any such line once
  the session is finished (never while `DRAFT` — the carried-forward figure
  is exactly the hidden expected figure, so revealing it early would be the
  same blind-counting leak as showing `expected_qty` itself).
- Compare stock tags it "Not counted" and lists it by default even though it
  tallies (the "only shows what doesn't tally" filter is `flag !== 'tally'
  || bookDiffers || isAutoFilled`), in both the on-screen table and the CSV
  export.
- The session list (`/sessions`) has a "Not counted" column
  (`count_sessions_summary.not_counted_count`, same null-while-`DRAFT`
  convention as `variance_count`/`variance_value`).
- The session audit trail's "finished" event states how many products were
  carried forward.
- Correcting a carried-forward line (pre-lock, from Compare, or a post-lock
  adjustment) always clears `is_auto_filled` — a correction is a real,
  asserted figure, never itself a carry-forward.
- It does **not** need a reconciliation reason: `lock_count_session`'s
  precondition is unchanged (every line with `variance <> 0`, or with
  `ledger_qty` disagreeing with `expected_qty`, needs a reason) — a
  carried-forward line has `variance = 0` by construction, so there's
  nothing to explain *unless* it also happens to have a book difference,
  in which case Reconcile shows a small note that the physical figure on
  that line was never actually verified, alongside the usual book-diff
  reasoning.

Finishing with blanks still requires an explicit choice: `finish_count
_session`'s `p_carry_forward_blanks` parameter (renamed from
`p_zero_fill_blanks`) still raises rather than silently proceeding if
blanks remain and the caller didn't opt in — the "N products not yet
counted" confirmation step is unchanged, only its wording and its one
button ("Carry forward expected values") changed.

## Three-figure comparison (phase 5)

A count line can carry up to three independent figures: `expected_qty`
(frozen at finish), `physical_qty` (what was counted), and `ledger_qty`
(optional, what the department's own stock book says — recorded
independently, and may be left unrecorded entirely). Variance is always
**physical vs. expected**, never physical vs. ledger — the ledger figure is
informational, not authoritative, and comparing physical against it instead
would let a wrong book figure quietly mask (or manufacture) a real physical
loss.

The comparison computes two flags per line, kept deliberately separate
rather than collapsed into one "variance" concept:

- **Primary** (`short` / `excess` / none): from `physical_qty − expected_qty`.
  Negative is short (red), positive is excess (green).
- **`bookDiffers`** (independent, secondary): true whenever a `ledger_qty`
  was recorded and it disagrees with `expected_qty` — regardless of what the
  primary flag says.

A line is hidden (fully tallies) only when neither fact holds. This
produces exactly the three cases SPEC.md's phase-5 brief describes:

- Physical differs from expected, ledger not recorded or matches expected →
  a real physical variance. Primary flag only.
- Physical matches expected, but a recorded ledger figure disagrees →
  **Book differs** only, amber, not a shortage — the prototype's Eva Water
  case. The department's book is wrong; the stock is fine. Value is shown as
  "—", not a fabricated ₦0.
- All three figures differ → both flags render together (a primary
  short/excess tag *and* a Book differs tag on the same row), so the two
  separate problems — a real loss, and a wrong book — stay visible as two
  separate facts rather than merging into a single ambiguous label.

Editing a physical count from the Compare screen (`correctCountEntry` →
`record_count_adjustment`) recalculates the variance immediately and always
writes an `adjustments` row (previous value, new value, who, when) — even
before a session locks — but never touches the frozen `expected_qty`.

## Reason codes (phase 6)

A fixed, managed set (`reason_codes` table — not a Postgres enum, since
enum values can never be removed and carry no per-value active flag, which
"add a code, retire a code, never delete a used code" requires), seeded with:

| Code | Label | Applies to | Requires a note |
|---|---|---|---|
| `BREAKAGE` | Breakage | Physical variance | No |
| `SPILLAGE` | Spillage | Physical variance | No |
| `UNRECORDED_SALE` | Unrecorded sale | Physical variance | No |
| `TRANSFER_NOT_POSTED` | Transfer not posted | Either | No |
| `POSTING_ERROR` | Posting error | Either | No |
| `EXPIRED_DAMAGED` | Expired or damaged | Physical variance | No |
| `UNDER_INVESTIGATION` | Under investigation | Either | No |
| `OTHER` | Other | Either | **Yes** |

A count line carries up to two *independent* reasons, never one collapsed
concept: `reason_code_id`/`note` explain a physical variance (counted ≠
expected); `book_diff_reason_code_id`/`book_diff_note` explain a book/ledger
discrepancy (counted = expected, but `ledger_qty` disagrees) — a bookkeeping
problem, not a physical loss, per phase 5's Three-figure comparison. Each
reason's chip list is filtered by `applies_to`: `BREAKAGE`/`SPILLAGE`/
`UNRECORDED_SALE`/`EXPIRED_DAMAGED` only make sense as a physical explanation
and never appear on a Book differs line; `TRANSFER_NOT_POSTED`/
`POSTING_ERROR`/`UNDER_INVESTIGATION`/`OTHER` can explain either. `OTHER`
requires a non-blank note — enforced both in the UI and, authoritatively,
inside `lock_count_session()` (see Locking below), via `requires_note` on the
row rather than a hardcoded check, so an admin-added code can opt into the
same rule.

Admin-manageable (`/products/reason-codes`, ADMIN-only): adding a code
inserts a row; retiring one sets `is_active = false`. A retired code keeps
showing on every historical line that used it (the Reconcile screen renders
a line's already-assigned code even when it's no longer in the active chip
list) — it simply stops being offered for new selections. There is no delete
action anywhere in the codebase for this table, so "never delete a code
that's been used" holds structurally, not by a runtime guard someone could
forget.

## Correcting a miscount from Reconcile (follow-up, no phase number)

Reconcile's per-line "Correct" control (same `record_count_adjustment` RPC
and dialog Compare stock's own "Correct" already used) lets a genuine
miscount be fixed without leaving the Reconcile screen — type the real
figure, give a reason, and if the corrected quantity now exactly equals
`expected_qty` (and there's no book difference), the line drops out of the
outstanding list immediately, same as Compare. This existed since phase 6
but was a small, easy-to-miss text link; it's now a real bordered button
(`min-h-11`, matching this screen's existing 44px-minimum-touch-target
rule) so it isn't mistaken for absent.

**Correcting to a tally clears the stale variance reason.** If a line had
already been tagged with a reason (e.g. "Breakage" for a shortage) and a
later correction brings it to match `expected_qty` exactly,
`record_count_adjustment` now also clears `reason_code_id`/`note` — a
reason that no longer describes any real discrepancy shouldn't linger in
the database, and leaving it would incorrectly keep an `UNDER_INVESTIGATION`
line "open" on that report forever even after the miscount was fixed. Only
the *variance* reason is cleared this way; `book_diff_reason_code_id` is
untouched, since a book/ledger discrepancy has nothing to do with the
physical figure. A correction that changes the quantity but *doesn't* bring
it to an exact tally leaves any existing reason in place unchanged.

Post-lock adjustments (`raisePostLockAdjustment`, the append-only "Raise
adjustment" path) are a deliberately different mechanism — see "Post-lock
adjustments" below — and were left as-is: they never remove a line or touch
`reason_code_id`, since a locked line's certified figures and reasons are
permanent by design.

## Locking (phase 6)

**Locking is only permitted when every non-tallying line has a reason** —
re-validated entirely server-side, inside `lock_count_session()`, from the
database's own current state, never from what the client last rendered
(CLAUDE.md's "never rely on the button being hidden" quality bar). Two
independent checks, matching the two independent reason concepts above:
every line with `variance <> 0` needs `reason_code_id` set (and a note if
that code's `requires_note`); every line with `ledger_qty` disagreeing with
`expected_qty` needs `book_diff_reason_code_id` set (same note rule). Either
check failing blocks the lock and reports how many lines of each kind are
still outstanding.

On lock: `select ... for update` takes a row lock on the session for the
transaction's duration (so a second, concurrent lock attempt on the same
session serialises behind the first and then correctly sees `status =
'LOCKED'`, rather than a race letting both through), then status flips to
`LOCKED`, `locked_at`/`locked_by` are stamped, and every `count_lines` row
belonging to the session becomes structurally frozen: a `before update`
trigger (`count_lines_lock_guard`) rejects *any* update to a locked session's
count lines — figures, reasons, notes, all of it — regardless of what code
path attempts it, the same defence-in-depth pattern as phase 3's
`check_business_day_lock`.

**No stock movement dated on or before the locked `as_at_date` may be posted
for that department afterwards** — this needed no new code this phase:
`check_business_day_lock` (phase 3) already fires on every `movements`
insert and already checks for a `LOCKED` session covering the movement's
department and business day. The instant `lock_count_session` sets a
session's status to `LOCKED`, that existing trigger enforces the rule
against it automatically.

## Post-lock adjustments (phase 6)

A locked session's figures are read-only, but `record_post_lock_adjustment()`
lets a later correction be **appended**, never applied in place: it only
ever inserts a new row into `adjustments` (mandatory reason, who, when) — it
never writes to `count_lines` (which the lock guard trigger would reject
regardless). `previous_qty` on a new adjustment is the most recent
*effective* figure: the certified `physical_qty` if this is the line's first
adjustment since locking, otherwise the prior adjustment's own `new_qty` —
so a chain of adjustments (e.g. `5 → 6`, later `6 → 7`) reads as one coherent
chronological ledger, while `count_lines.physical_qty` itself keeps reading
`5` — the original certified figure — forever. A line's display always shows
both: the certified figure exactly as locked, and the full adjustment
history underneath it, in order. This is the structural difference between
"I edited it later" (indefensible) and "here is the original, and here is
the logged correction on top of it" (defensible) — SPEC.md's phase 6 brief,
implemented literally rather than as a UI convention.

The full session audit trail (one view per session — `/reconcile/[id]`'s
"Audit trail" tab, `getSessionAuditTrail()`) is synthesized, not stored: it
merges `count_sessions` (created/finished/locked, each with who/when),
every reason attachment on `count_lines` (`reason_set_at`/`book_diff_reason
_set_at`), and every `adjustments` row — tagging each adjustment pre-lock or
post-lock by comparing its `created_at` to the session's `locked_at`, since
there's no separate column for that distinction — into one chronological
list. This is the one view an auditor shows if a figure is ever challenged.

## Reporting model (phase 7)

Every report in this phase — Stock ledger, Count history, Repeat variances,
Variance by reason, Period summary — reads straight from
`get_department_balance` and direct `movements`/`count_lines`/`adjustments`
queries in application code. No new stored totals, no new views, no new RPC
functions: the same principle CLAUDE.md's Conventions section states for
balance queries generally, and the same single-consumer-aggregation-in-
application-code precedent phase 6's own reports (variance by reason, under
investigation) already established. A report can never drift from the
records behind it, because it has no figure of its own to drift.

**Stock ledger drill-down** ("show me why," `/ledger/[productId]`): every
movement matching exactly the predicate `get_department_balance` itself
sums for that product/department/as-at-date (`to`/`from` = the department,
`business_day` ≤ the chosen date) — the list screen's figures and the
drill-down's movement list can never disagree, because they're computed
from the same rows. `adjustments` rows are deliberately not shown here:
they correct a *physical count* (phase 5/6), never touch `movements`, and
this core accounting rule means closing quantity is a pure movements sum —
an adjustment has no part in it.

**Period summary**: opening/closing value come from two
`get_department_balance` calls at the range's boundary dates (the function's
own `opening_qty`/`closing_qty` split already means "balance as at the start
of this date" vs. "balance as at the end of this date," so no new logic is
needed for period boundaries). Total received/issued value for the *whole*
range is a direct `movements` sum instead, mirroring `get_department_balance`'s
inbound/outbound convention movement-by-movement (`to_department_id` = this
department and `type <> 'OPENING'` counts as received; `from_department_id`
= this department counts as issued; a reversal's quantity nets negative in
whichever side its original counted in) — necessary because the balance
function only ever returns a single day's received/issued figures, not a
range total.

**PDF exports**: one shared shell, `lib/pdf/ReportDocument.tsx`
(`@react-pdf/renderer` — chosen over `pdfkit`'s lower-level API and a
Puppeteer/real-HTML approach that would need a headless-Chromium binary in
the Vercel serverless runtime) — hotel name, report title, department/date
scope line, "Generated ‹date› by ‹name›," then the data, matching this
phase's brief verbatim. Text uses `lib/pdf/fonts/DejaVuSans.ttf`, not
Inter/Noto Sans: Google Fonts' per-subset static files aren't cumulative
(the "latin" subset covers ASCII and the minus/dash punctuation this app's
own sign-formatting uses but not the Naira sign; "latin-ext" covers the
Naira sign but not ASCII or those dashes), so no single Google-Fonts subset
file could print everything these reports need — confirmed with `fontkit`
before choosing DejaVu Sans, one file that covers all of it.

**Indexes**: `20260724110000_phase7_reporting_indexes.sql` replaces
`movements`' single-column `from_department_id`/`to_department_id` indexes
(phase 1) with composite `(department_id, business_day)` indexes — several
reads this phase added (the period summary's movements sum, the ledger
drill-down) filter by one department column *and* a business_day range
together, a shape phase 3's `/movements` filter also has but was never
indexed for. Added pre-emptively, sized for this spec's target scale
(~1,000 products / ~8 departments / months of movements) rather than
measured against today's real data (12 movements total, too small for
`EXPLAIN` to prefer an index scan either way) — same reasoning as the
`pg_trgm` index added ahead of need in the search-performance work.

## Shared messages (follow-up, no phase number)

One room, every signed-in user (any of the four roles, any department) can
read and post in — a company-wide chat, not scoped by department or role.
The first live feature in the app: every other screen is request/response
(submit, then the page refreshes or `router.refresh()`s); `/messages`
updates for everyone with the tab open, with no refresh, via Supabase
Realtime.

**Why this needed real RLS, unlike everything else.** Every other table's
only real access path is `lib/supabase/admin.ts`'s service-role client,
server-side, which bypasses RLS entirely — the Conventions section's "every
such action must check the caller's role in application code first" rule is
what actually protects those tables, not Postgres policy. A Realtime
subscription is different: it runs in the browser, as the signed-in user's
own session, through `lib/supabase/client.ts` (anon key), and Postgres RLS
is what actually gates what that subscription can receive. `messages` has
exactly one policy, `messages_select`, granting read access to any
authenticated session — no insert/update/delete policy exists for anyone.
Writes still go through `postMessage()` (`lib/messages/actions.ts`, the
usual service-role/admin-client path) — an insert via the service-role
client still triggers a Realtime broadcast to every subscribed browser
client, since Realtime listens to Postgres's replication stream, not to
which client performed the write.

**Denormalized author name/role.** `messages.author_name`/`author_role`
duplicate what's on `profiles` at the moment of posting, written by
`postMessage()` alongside the message itself
(`20260729090100_messages_author_denorm.sql`). This isn't the pattern used
elsewhere (`movements_detail` joins `profiles` live, so a name change shows
up on old records too) — it exists because a Realtime `INSERT` payload is
the raw row only, no join, and `profiles_select`'s RLS (`id = auth.uid() or
admin`) means a browser session can't look up *another* user's name/role to
resolve a live-arriving message the normal way. The tradeoff (a later name
change doesn't retroactively relabel old messages) is accepted as correct
for a chat log, not worked around.

**Immutable, like movements.** No update or delete policy exists for
`messages`, for anyone, including admins — once posted, a message is
permanent, the identical rule `movements` already lives by (see
Conventions). There is no reversal-equivalent for a message; the closest
analogue, "post a correction as a new message," is left to the user rather
than built as a feature.

**No optimistic send.** The composer doesn't render a message locally on
submit — it waits for the same Realtime event everyone else receives,
including the sender's own message, so there's one single source of truth
for what actually got posted rather than a client-side echo that has to be
reconciled/deduplicated against the real row once it arrives.

**Plain text only.** No attachments — would need Supabase Storage, unused
anywhere else in this app, and was explicitly out of scope for this pass.

## Non-stocking departments (follow-up, no phase number)

`departments.stocks_products` (default `true`) marks a department that
receives transfers from the central store but never holds an ongoing ledger
balance — a kitchen is the canonical example: items move in, but nothing is
counted, reconciled, or given an opening balance there. The central store
itself can never be flagged this way (`lib/departments/actions.ts` forces
`stocksProducts = true` whenever `isCentralStore` is true, regardless of
what the form submitted) — it's the source of every transfer in the app.

**What changes for a non-stocking department:**
- Requisitioning to it no longer requires the product to be pre-assigned
  (`product_assignments`) — every active product comes back usable in
  `searchProductsForRequisition`. This was already a UI-only gate, not a
  database rule (`validate_movement` has never checked `product_assignments`,
  only `departments.is_central_store`), so waiving it needed no RPC/trigger
  changes, only an application-layer check.
- It's excluded entirely from Take Stock, Compare, Reconcile, Opening
  balances, the Stock ledger, and Sales entry's department list — none of
  these have anything meaningful to offer a department with no running
  balance (`get_department_balance` requires `product_assignments` rows to
  return anything at all; a non-stocking department may have zero, so
  there's no "expected" figure to count against, no ledger to display, no
  opening figure to set).
- Its own record of what it received **is** its Requisition history,
  scoped to itself (see below) — not a separate screen. Deliberately not
  built as its own thing, since Requisition history already is exactly
  "every transfer in, grouped by day," and a `DEPARTMENT_USER` at a
  non-stocking department already only sees their own department's groups.

It otherwise behaves like any department — still selectable everywhere
that isn't balance-dependent (the admin Departments list, Movements'
filter, Requisitions' destination picker, product-assignment screens,
where assigning is still technically possible, just never required).

## Grouped history & receipts (follow-up, no phase number)

Sales history and the new Requisition history both show one line per
**batch** — business day + department + who posted it — instead of one row
per movement, opening into a compact, receipt-styled detail view. The
grouping key is a real batch, not an approximation: `post_sales_batch`/
`post_requisition_batch` each post an entire batch under one `created_by`
in a single transaction, so business_day+department+created_by reliably
identifies one real posting event. A second, separate batch hitting the
same department on the same day (e.g. someone adds more sales later) is
deliberately its own group/receipt, not merged into the first — confirmed
before building.

Sales groups by `from_department_id` (the selling department — the only
side a SALE has); Requisitions groups by `to_department_id` (the
destination — `from_department_id` is always the central store on every
row and groups by it would be meaningless). Grouping happens in
application code (`lib/sales/actions.ts`'s `listSalesHistoryGroups`,
`lib/requisitions/actions.ts`'s `listRequisitionHistoryGroups`), same "no
new view for one consumer" precedent every other report in this app
follows — the underlying `movements_detail` rows are fetched once (same
filter/scope helper the flat list and CSV export already used, capped like
the export is), grouped, and **the groups are paginated, not the raw
rows**, so a batch can never be split across two pages.

**Receipt view** (`components/receipt/ReceiptView.tsx`, shared by both):
addressed by query string (`?department=&day=&by=`), since a group has no
single row/id of its own to route by. Deliberately outside this app's usual
Ink/Teal-now-Graphite system — black-and-white/grey throughout, a dark
gradient header card (hotel name, batch/entered-by/date, department) above
a clean white line-items card, `--radius-premium`/`--shadow-premium`. Even
an override or reversed line gets a small monochrome tag here rather than
the amber/red used on every other screen — a receipt stays black-and-white,
no exceptions. A totals row (item count + total quantity) closes out the
line-items card. Each receipt has a matching PDF export
(`lib/pdf/ReceiptDocument.tsx`, reusing the font/colour setup every other
PDF export in the app already shares from `lib/pdf/theme.ts`) — visually
simpler than the on-screen version (a solid dark header bar, not a
gradient; react-pdf's gradient primitives were a reliability tradeoff not
worth taking for a detail that isn't what "match the reference image"
was actually asking for — that's the on-screen view's job).

## Purchase amounts, purchase orders, stock adjustments, Reports (follow-up, no phase number)

Decisions asked and answered before building:

- **Purchase amount = total paid for the line; stock valuation unchanged.**
  `movements.amount` (PURCHASE only) records what was paid; unit price on
  receipts is amount ÷ quantity. Every stock value (ledger, dashboard,
  variances, receipts for other types) still uses `products.unit_cost` —
  recording a purchase never revalues stock or shifts past figures.
- **Purchase orders: approval unlocks the PDF; stock arrives later.** The
  storekeeper (or admin) raises a PO (`purchase_orders` +
  `purchase_order_lines`, saved atomically by `save_purchase_order()`); an
  ADMIN approves or rejects it with a reason; a rejected PO can be edited
  and resubmitted (back to PENDING) or withdrawn (deleted — only PENDING/
  REJECTED ever can be). An approved PO downloads as a PDF reproducing the
  hotel's own paper template. When goods arrive, "Receive goods" opens
  Purchases prefilled with the PO's stock-linked lines (quantity in bottles
  entered then — PO quantities are free text like "2 crates"); posting
  calls `post_purchase_batch(..., p_purchase_order_id)`, which refuses an
  unapproved PO and marks it RECEIVED in the same transaction.
  PO lines are free-text descriptions (much of what the hotel orders —
  fresh food, diesel, knives — is never stock) with an optional link to a
  product; only linked lines can be received into stock. Statuses:
  PENDING → APPROVED/REJECTED → RECEIVED.
- **Adjustments: admin only, both directions, a reason category plus a
  required note.** A new movement type, `ADJUSTMENT`, one-sided: an
  increase sets `to_department_id`, a decrease `from_department_id`
  (`movement_department_shape` enforces exactly one). Because
  `get_department_balance` already counts every to-side non-OPENING
  movement as received and every from-side movement as issued, adjustments
  flow into the ledger with no change to that function. Categories live in
  `lib/movements/labels.ts` (Expired, Damaged, Breakage, Lost, Staff/house
  use for removals; Found, Returned for additions; Correction, Other for
  both). `post_stock_adjustment()` refuses a removal larger than the
  department's closing balance for that business day. Adjustments reverse
  like any movement (admin only) and respect business-day locking. Not to
  be confused with the phase-5/6 `adjustments` *table*, which corrects a
  physical count, never stock.
- **One Reports section** (`/reports`): Overview (ADMIN/AUDITOR — totals per
  transaction type for a date range plus the latest receipts), Sales,
  Requisitions, Purchases, Purchase orders, Adjustments, All movements,
  Audit reports. Every transaction group opens a receipt.

**Receipts** (`/reports/receipt?kind=SALE|REQUISITION|PURCHASE|ADJUSTMENT
&day=&by=[&department=][&po=]`, loaded by `lib/receipts/actions.ts`
`getReceipt()`): one model for every type — a receipt is the group of
movements one person posted on one business day (per department, except
purchases). Dark-green header (hotel, type, reference, headline party,
grand total, detail tiles), perforated tear line, itemised table with unit
price/cost, value, flags and notes, totals block; printable (print CSS
hides the app chrome) and downloadable as a matching A4 PDF
(`/reports/receipt/pdf`, `lib/pdf/ReceiptDocument.tsx`). Purchases show
amount paid; everything else shows value at cost. The old
`/sales/history/receipt` and `/requisitions/history/receipt` URLs (and
their `export-pdf`) redirect here.

### Instant product search and purchase-order price suggestions (follow-up)

**Search never waits on the network.** Every product picker (Purchase
orders, Purchases, Requisitions, Sales entry, Adjustments, a department's
"add products" box) filters a list already held in the browser:
- **The product catalogue** (id, code and name only) is cached in memory
  and in `localStorage`, and revalidated in the background at most every
  three minutes.
- **The screen's stock figures** for the chosen department and day are
  loaded once, in a single call (`lib/search/useServerContext.ts`). They
  refresh after a posting, when the tab regains focus, and when more than
  30 seconds old on reuse.

Every posting still re-checks stock on the server, so a figure that went
stale between refreshes can never let a bad posting through.

**Matching tolerates typos and abbreviations** (`lib/search/fuzzy.ts`):
exact match beats starts-with, which beats word-prefix, then contains, then
per-word typo tolerance. A word may be off by one edit at 4–5 letters or two
edits at 6+ letters; 1–3-letter words must match as a prefix. "Garru" finds
Garri, "hiniken" finds Heineken and "dbl" matches Double. Products the
screen's department actually stocks win ties.

**Price suggestions on purchase orders.** While a line's description is
typed, "Last bought" cards show past prices for the closest-matching items
(typos included), drawn from the last year of:
- priced purchase order lines (rejected orders excluded),
- stock purchases,
- not-stocked purchases.

Reversed entries are excluded. Each card shows the line total, the quantity,
the date and the source (PO number or "Purchase"). Tapping a card fills the
correctly spelled name, the quantity and the price, and links the stock
product if the history has one; all of these stay editable.
Stock-product matches for linking are listed underneath.

### Editing approved purchase orders (follow-up)

An approved order can still be edited (items added, quantities or prices
changed) until its goods are received. An ADMIN's edit keeps it APPROVED
(every line must stay priced) and is stamped `amended_by`/`amended_at`,
shown as "Edited after approval" on its timeline. A STOREKEEPER's edit
sends it back to PENDING for an admin to approve again. A RECEIVED order is
locked: its goods are already recorded as a purchase. The PDF and "Receive
goods" always use the current version. `save_purchase_order()` enforces all
of this.

### Unstocked purchase items, PO pricing, receipt drawer (follow-up)

- **Purchases can include items that aren't stock.** Typing in the
  Purchases search box offers every active catalogue product; picking one
  records a whole-bottle quantity into the central store (a product the
  central store didn't stock yet is assigned to it by
  `post_purchase_batch`, so it appears in the central ledger). Anything not
  in the catalogue (goat meat, diesel, a knife) can be added as **"not
  tracked in stock"**: a description, a free-text quantity ("20kg",
  optional) and the amount paid. Those lines go into
  `purchase_unstocked_lines` — never `movements`, never a department,
  never a new product — and appear only on the purchase receipt and in the
  purchase totals (amount paid, "N items not stocked"). A PO line without
  a product link becomes such a line when the order is received.
- **Unstocked lines reverse like movements.** ADMIN/STOREKEEPER press
  "Reverse" on the line in its purchase receipt and give a reason;
  `reverse_unstocked_purchase_line()` appends a copy tagged
  `reversal_of_id` (with the reason in `note`) and every total nets it as
  negative. The original is never edited or deleted. A line reverses at
  most once (a partial unique index makes this race-proof), and a reversal
  can't itself be reversed. The reversal row is filed under whoever
  reversed it, like a movement reversal, so it lands on the same receipt
  only when that person also entered the purchase; the original always
  shows "Reversed". There's no business-day lock: these lines belong to no
  department, so no count session covers them.
- **POs can be submitted incomplete.** A line needs only a description;
  quantity and price are optional (`purchase_order_lines.amount` is
  nullable). An ADMIN reviewing a PENDING order can edit every line, fill
  in missing prices/quantities and "Save & approve" in one step.
  `approve_purchase_order()` refuses while any line still has no price, so
  an approved PO (and its PDF) is always fully priced.
- **Requisition receipts show no prices or values** — on screen, in print
  and in the PDF — because department staff see them. The Reports overview
  shows requisitions in bottles only.
- **Receipts open in a slide-over drawer** from every list (Sales and
  Requisition history, Reports overview/Purchases/Adjustments, a PO's
  timeline), so the list stays where it was. Ctrl/⌘-click or "Full page"
  still opens the standalone receipt URL. Print and PDF work from the
  drawer.
- **Native dropdown options** render dark ink on white everywhere
  (`select option` in `app/globals.css`) — dark-surface selects otherwise
  inherited their white text into the OS's white option list.

## Phase 1 scope decisions (asked and answered before building)

- **Currency valuation**: computed now in `get_department_balance`, not
  deferred.
- **Home page**: the prototype's full dashboard (stats, today's counts, stock
  ledger summary, repeat variances, movements feed) was initially rebuilt
  with the same hardcoded sample figures as the prototype, deferring the
  live wiring to phases 5–7 — since replaced by real queries (see
  `lib/dashboard/actions.ts` and CLAUDE.md's "Dashboard wired to live data"
  follow-up) now that phases 5/6 exist to query. Storekeeper/department_user
  get a simpler placeholder home instead of this dashboard.
- **Nav scaffolding**: every sidebar item from the prototype exists as a real
  route from phase 1, role-filtered per the table above; unbuilt ones show a
  "Coming in phase N" placeholder card.
- **Seed data scale**: literal to the brief — central store + Bar + Kitchen,
  10 products, not the prototype's full 5-department/674-product numbers.

## Phase 2 scope decisions (asked and answered before building)

- **New user credentials**: a one-time temporary password shown in the UI,
  not an invite email — no SMTP provider is configured for this project yet
  (`supabase/config.toml`'s `[auth.email.smtp]` is commented out).
- **Products list pagination**: plain page-based (50/page) over virtualised
  scrolling — SPEC.md offered either; no virtualisation library was already a
  dependency, and 1,000 rows at 50/page is not a performance problem for a
  normal paginated query.
- **Shelf-order drag-and-drop**: native HTML5 drag-and-drop, desktop only, no
  new dependency — mobile always uses the plain number input instead, so
  native DnD's touch-device weaknesses never matter here.
- **CSV import**: `papaparse` added as a dependency (quoted commas/embedded
  newlines aren't worth hand-rolling). Only valid rows are written; invalid
  rows are skipped and reported with their row number and reason rather than
  blocking the whole file. A row's `shelf_order` applies to every department
  listed on that row — the format has no way to give the same product a
  different shelf position per department in one row; use the per-department
  screen for that instead. Export always leaves `shelf_order` blank so that
  export → edit → re-import round-trips without disturbing existing shelf
  positions (the import RPC only overwrites `shelf_order` when a row supplies
  one).
- **Departments needing confirmation**: SPEC.md asks for a confirmation
  dialog with reference counts specifically for department deactivation; user
  and product deactivation are single-click actions with no dialog, since
  SPEC.md doesn't ask for one there and their consequences are already
  reversible (reactivate) and low-blast-radius.

## Zero-sales convention (phase 4)

Sales entry is search-driven: a product never searched-and-added to a batch,
and a product explicitly entered with a sale of zero, both mean "zero sales"
to the balance function — but they must not be conflated in the UI, since
which one happened determines whether anyone actually checked that product
today.

- **Absence** (never added to the batch): no movement is written. This is
  the normal case for the majority of a department's products on any given
  day — `get_department_balance` already treats a missing movement as zero,
  so nothing needs to change there. Before posting, the batch screen states
  plainly how many of the department's assigned products fall into this
  bucket, and that count is clickable to reveal exactly which products.
- **Explicit zero** (added to the batch with a typed `0`): also writes no
  movement — a zero-quantity `SALE` would be indistinguishable in effect from
  no row at all, and `movements.quantity`'s `check (quantity > 0)` constraint
  (unchanged since phase 1) would reject it outright. The line is still
  tracked as "touched" for the batch's own zero-sales summary, so explicitly
  confirming "checked, nothing sold" correctly removes that product from the
  "will be posted as zero" count — that bookkeeping lives entirely in the
  batch/draft, not in the movements table. There is no way to later
  distinguish "explicitly checked zero" from "never touched" once posted,
  since neither leaves a row — an accepted consequence of "never write empty
  movement rows for either case."
- A correction line (see below) may also resolve to zero: reversing an
  existing sale and entering `0` as the corrected figure reverses the old
  movement and simply writes no replacement.

`post_sales_batch` enforces this: it loops every line, and only inserts a
`SALE` row when the line's quantity is greater than zero (see
`20260722150000_phase4_sales.sql`).

## Draft batch behaviour (phase 4)

Sales batches are built incrementally and can run to 80+ products in one
sitting, so the in-progress batch is persisted server-side (`sale_drafts`
table) as each line is added or removed — not just held in browser state —
tied to **(created_by, department, business_day)**. Two people building a
batch for the same department/day get independent drafts; the same person
switching between two different business days (or departments) for the same
department automatically saves and restores each day's own draft, since
changing either field is a real context switch to a different day's opening/
received figures, not a continuation of the same batch.

- A draft is not a movement — it has no accounting effect until
  `post_sales_batch` runs, and unlike `movements` it is fully mutable: it can
  be updated in place and deleted outright, since `sale_drafts` carries no
  audit/immutability requirement.
- Returning to the Sales entry screen with an unposted draft for the
  currently-selected department and business day restores it automatically
  and says so ("An unposted draft for X on Y was restored below").
- "Clear batch" deletes the draft outright (`clearSalesDraft`), not just the
  in-memory lines.
- Posting a batch clears its draft as the final step of `postSalesBatch` —
  a posted batch has no further use for its staging row.

## Phase 3 scope decisions (asked and answered before building)

- **Batch UI pattern**: the prototype's Requisitions screen posts one line
  immediately ("Record requisition"), with no staged batch table — but the
  phase brief explicitly describes add/remove/post-once, matching the
  Sales screen mock instead. Built as a staged batch (Sales-style) on both
  Purchases and Requisitions, confirmed before building.
- **Movements list route**: a new `/movements` route and nav item rather than
  building into the existing `/history` route, which is reserved for phase
  7's count-session history — confirmed before building.
- **"Flagged for review" override count**: a stat on the new `/movements`
  page (always) plus one live tile on the otherwise-still-hardcoded
  dashboard (ADMIN/AUDITOR only) — confirmed before building, since
  SPEC.md explicitly asks for the auditor to see this count somewhere.
- **Reversal shape**: same from/to/type as the original, not a flipped
  direction — see "Reversal model" above for why, and why there is no
  `reversed_by_movement_id` column.
- **Purchases product search scope**: restricted to products assigned to the
  central store, not stated verbatim in this phase's brief but a direct
  consequence of "balance queries always go through `get_department_balance`,
  never hand-roll a movement sum" — that function only returns assigned
  products, so an unassigned one would have no "current quantity" context.
- **Received by**: a required `Select` of active `DEPARTMENT_USER` profiles
  at the destination department, not a free-text field — `received_by`
  references `profiles(id)` in the phase-1 schema, so it has to be an actual
  account.

## Phase 4 scope decisions (asked and answered before building)

- **STOREKEEPER on Sales entry**: phase 3's nav table (and `lib/nav.ts`)
  originally scoped Sales entry to ADMIN + DEPARTMENT_USER only. Confirmed
  before building that phase 4's brief granting STOREKEEPER posting access
  too (for any non-central department) was intentional, not a slip — both
  `lib/nav.ts` and the nav table above now list STOREKEEPER.
- **Sales history location**: not in `design/ui-draft.html` at all (the
  prototype's own "History" nav item is reserved for phase 7's count
  sessions) — confirmed before building as a new `/sales/history` route and
  nav item, rather than a tab bolted onto `/sales` or folded into the
  existing `/movements` list (which already surfaces `SALE` movements, but
  without sales-specific column framing or a dedicated place for
  DEPARTMENT_USER/STOREKEEPER to land).
- **Correction atomicity**: confirmed before building that a correction line
  (reverse the existing sale, post the corrected figure) is staged in the
  batch like any other line — nothing touches the database until "Post
  sales" — and `post_sales_batch` performs the reversal and the new insert
  together inside its own loop iteration, in the same transaction as every
  other line in the batch. The alternative (reversing immediately when
  "Reverse & correct" is chosen, batching only the corrected figure) was
  rejected: it would leave a reversed-but-not-yet-replaced line as a real
  possibility if the rest of the post failed, which the "all lines or none"
  quality bar is specifically meant to prevent.
- **Re-adding a product already in the current batch**: unlike Purchases/
  Requisitions (where re-searching a product already in the batch increases
  its quantity, since those are additive movements), Sales is a single
  closing figure per product per day — re-picking a product already staged
  shows "already in this batch, remove it below to change the figure"
  instead of merging quantities.

## Phase 5 scope decisions (asked and answered before building)

- **Session list location**: the phase brief's "Session list" section (find
  an in-progress or past session, filter, open it) needs a home, but
  `design/ui-draft.html`'s own "History" nav item is reserved for phase 7's
  richer reports/exports. Confirmed before building: a brand-new nav item
  and route, `/sessions`, rather than pulling `/history` forward or folding
  the list into `/count`'s own landing page.
- **Ledger record entry point**: the optional ledger-figure second pass has
  no nav slot of its own (and would collide in name with the existing phase-
  3 "Stock ledger" balance-view nav item, an unrelated concept). Confirmed
  before building: a second tab on the take-stock screen itself
  (`/count/[id]`), enabled once the count is finished, rather than a link off
  the Compare screen.
- **Department picker for Take stock**: includes the central store, unlike
  every other department picker in the app (Purchases/Requisitions/Sales all
  exclude it) — a direct consequence of the central store having its own
  expected-quantity formula in this phase's brief, meaning it's counted too.
- **Virtualisation**: not added for the 150-item count list — measured
  before deciding, following the phase-2 precedent of not reaching for a new
  dependency until a real dependency exists. `React.memo` per row plus a
  single stable `onChange` reference keeps a keystroke's re-render scoped to
  one row regardless of list length.

## Phase 6 scope decisions (asked and answered before building)

- **Reason codes: enum vs. lookup table**: the phase brief's "add a code,
  retire a code, never delete a used code" can't be built on the phase-1
  `reason_code` enum (Postgres enum values can be added but never removed,
  and there's no per-value active flag) — moved to a managed `reason_codes`
  table. Not really an open question so much as a technical constraint, but
  worth recording since it retires a phase-1 type.
- **Reports navigation**: `/reconcile/reports` (variance-by-reason) and
  `/reconcile/investigation` (open "under investigation" items) — confirmed
  before building as sub-routes reachable only from the `/reconcile` landing
  page, not new top-level nav items, leaving "reports/exports" as phase 7's
  broader umbrella per the phase list below.
- **Reason-codes admin location**: confirmed before building to fold into
  the existing Products page (`/products/reason-codes`, linked from its
  toolbar) rather than a new Administration nav item — both are admin-managed
  lookup-style lists.
- **Book-differs' narrower reason set**: rather than a second, wholly
  separate code list, `reason_codes.applies_to` tags each code `VARIANCE`/
  `BOOK_DIFF`/`BOTH` — `TRANSFER_NOT_POSTED`/`POSTING_ERROR`/
  `UNDER_INVESTIGATION`/`OTHER` can explain either kind of line, the four
  physical-only codes (breakage, spillage, unrecorded sale, expired/damaged)
  never appear on a Book differs line. Chosen over a fully separate code set
  so the two concerns share infrastructure without letting a physical-only
  explanation get attached to a bookkeeping problem.

## Phase 7 scope decisions (asked and answered before building)

- **PDF library**: `@react-pdf/renderer` — confirmed before adding it as a
  new dependency, over `pdfkit` (lower-level, manual layout math) and a
  Puppeteer/real-HTML render (pixel-perfect against the app's own CSS, but a
  much heavier Vercel-serverless commitment — a headless-Chromium binary —
  than this app's existing small, purpose-fit dependencies like `sharp`/
  `papaparse`).
- **Reports navigation**: expand `/reconcile/reports` into a tabbed hub
  (`ReportsTabs`) covering Variance by reason, Repeat variances, Period
  summary and Under investigation — confirmed before building, over adding
  new top-level sidebar items or folding everything into `/history` instead.
  Continues phase 6's own precedent of keeping report pages off the sidebar.
- **Count history's detail view**: confirmed before building that opening a
  session from `/history` reuses `/reconcile/[id]` directly rather than a
  new, stripped-down read-only page — same role gate, same data (variances,
  reasons, full audit trail), and that screen is already effectively locked
  down once a session is `LOCKED` (its one remaining action, "Raise
  post-lock adjustment," is a legitimate appended correction, not an edit to
  history — see "Post-lock adjustments" above).
- **Hotel name**: PDF headers print "De-Moon Hotel," confirmed against the
  login page's already-approved subtitle — and `components/app-shell
  /Sidebar.tsx`'s leftover "Grand Hotel" (copied verbatim from
  `design/ui-draft.html`'s own prototype text in phase 1, never caught since)
  was corrected to match in the same pass.

## The eight phases

1. **Foundation** — schema, auth, PWA shell, design system *(done)*
2. **Admin** — departments, products, CSV import, users *(done)*
3. **Central store** — purchases and requisitions *(done)*
4. **Sales entry** as a searchable batch, posted in one action *(done)*
5. **Stock count and variance comparison** *(done)*
6. **Reconciliation, reason codes and session locking** *(done)*
7. **Stock ledger, history, reports, exports** *(done)*
8. Mobile polish and Vercel deployment
