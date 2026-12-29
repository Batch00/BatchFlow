# BatchFlow v1.3.0 - Claude Instructions
*Own your flow. Personal zero-based budgeting app backed by Supabase, deployed on Vercel.*

## Tech Stack
- **React 18** - functional components and hooks
- **Tailwind CSS v4** - via `@tailwindcss/vite`; no `tailwind.config.js`
- **Vite** - build tool and dev server
- **vite-plugin-pwa** - PWA manifest, service worker, Workbox caching
- **Supabase** - Postgres database, email/password auth, row-level security, real-time subscriptions, Edge Functions
- **Vercel** - hosting; auto-deploys on every push to `main`
- **Recharts** - analytics charts
- **@dnd-kit** - drag-and-drop subcategory reordering
- **Lucide React** - icons

## Commands
```bash
npm run dev      # http://localhost:5173
npm run build
npm run preview
```

## Project Structure
```
src/
├── config.js                # App settings: REQUEST_ACCESS_ENABLED
├── context/
│   ├── AppContext.jsx       # All app state + Supabase CRUD; useApp() hook
│   ├── AuthContext.jsx      # Supabase auth; useAuth() hook; invite detection
│   └── ToastContext.jsx     # The app-wide failed-save message; useErrorToast() hook
├── lib/
│   └── supabase.js          # Supabase client (VITE_SUPABASE_URL + VITE_SUPABASE_ANON_KEY)
├── data/
│   └── defaultCategories.js # Seeded once for new users
├── utils/
│   ├── budgetUtils.js       # getCategorySpent, getSubcategorySpent, getProgressStatus, etc.
│   ├── formatters.js        # formatCurrency, formatDate, formatMonthLabel, getMonthKey
│   ├── recurringUtils.js    # getOccurrencesInMonth for recurring rule generation
│   ├── sessionGuard.js      # Sign-out that always works on this device
│   └── storage.js           # localStorage helpers (currentMonth + preferences)
├── components/
│   ├── budget/              # BudgetEmptyState
│   ├── categories/          # CategoryModal
│   ├── common/              # MonthSelector, ProgressBar
│   ├── layout/              # Layout, Sidebar, Header
│   ├── transactions/        # TransactionModal
│   └── UpdateNotifier.jsx   # SW registration + "updated" toast
└── views/
    ├── Auth.jsx              # Sign in only (no public signup)
    ├── SetPassword.jsx       # Forced password setup on first invite-link login
    ├── CantConnect.jsx       # Shown when Supabase can't be reached to refresh the session
    ├── Dashboard.jsx         # Category cards, recent activity, FAB
    ├── Budget.jsx            # Inline budget planning + inline rename
    ├── Transactions.jsx      # Transaction list with split-row display, FAB
    ├── Analytics.jsx         # Four-tab analytics: This Month, Trends, Subcategories, Activity
    ├── Calendar.jsx          # Monthly income and cash flow calendar
    ├── Categories.jsx        # Category + subcategory management
    └── Settings.jsx          # Install prompt, account, preferences, data export/import, admin invite panel

supabase/
├── copy_budget.sql           # copy_budget(): copies a month's budget in one transaction
├── demo_data.sql             # Demo account: read-only triggers + rolling monthly data
├── manual/                   # One-off SQL scripts, run by hand in the SQL editor
└── functions/
    ├── admin-invite/         # Edge Function: invite user by email (service role)
    ├── admin-list-users/     # Edge Function: list non-admin users
    ├── admin-revoke/         # Edge Function: delete a user account
    ├── demo-login/           # Edge Function: one-time token for the demo sign-in button
    └── refresh-demo-data/    # Edge Function: manual demo top-up (calls ensure_demo_data)
```

## Architecture

**`AppContext.jsx`** - single source of truth: `categories`, `transactions`, `budgets`, `currentMonth`. All CRUD talks directly to Supabase. `currentMonth` is persisted to localStorage; all other state comes from Supabase.

**Failed saves** - every mutation checks the error of every database call and returns something truthy only when it worked. A failure goes through `failSave(action, problem, error, options)` in `AppContext`: the raw error goes to the console, the user sees one plain message (`ToastContext.jsx`, one line per `action`), and what the save touched is reloaded so the screen matches the database. Never show a raw database error. Pass `quiet: true` when the caller shows its own message, as `TransactionModal` does for recurring transactions, so one failure never shows two. Forms stay open with their input unless the save returned something truthy. An update that matches no row is a failure (`updateRows`); a delete that matches no row is a success. Inserts use `insertRow`, which finds a row that was saved even though the reply was lost. Background work (generating pending payments, saving the theme) only logs its failures. Reloads after a failed save use `freshRead` (`utils/freshRead.js`), which skips the service worker's offline copy; normal reads must not.

**`AuthContext.jsx`** - wraps Supabase auth; exposes `user`, `loading`, `cantConnect`, `needsPasswordSetup`, `clearNeedsPasswordSetup`, `signIn`, `signOut`, `updateEmail`, `updatePassword`. No `signUp` - account creation is invite-only. On mount, reads the URL hash before calling `getSession()`; if `type=invite` is present and a session exists, sets `needsPasswordSetup: true` and strips the hash from the URL.

**Invite-only access** - open signup is disabled in the Supabase dashboard. New users are created exclusively via `supabase.auth.admin.inviteUserByEmail()` called from the `admin-invite` Edge Function, which is triggered from the admin invite panel in Settings. The admin account is identified by the `VITE_ADMIN_EMAIL` environment variable. The admin invite panel (invite form, user list, revoke button) is only rendered when `user.email === import.meta.env.VITE_ADMIN_EMAIL`.

**Invite flow** - user clicks invite link, lands on app with `type=invite` in URL hash, Supabase session is established automatically, `needsPasswordSetup` is set to `true`, `SetPassword.jsx` is shown instead of the app. After the user sets a password, `clearNeedsPasswordSetup()` is called and the app loads normally.

**Sign-out** - `signOut` in `AuthContext` always uses `scope: 'local'`, for real accounts and the demo, and so must any new call. All the Batch Apps share one Supabase user, so the default scope would end the session in every app on every device. `utils/sessionGuard.js` makes it always work on this device: if the normal sign-out fails or takes more than 3 seconds, it removes only the `sb-<project>-auth-token` keys and the sign-in page shows. The session then stays valid on the server until it expires or is revoked. The ids of ended sessions are kept in `batchflow:endedSessions`; the guard refuses to store such a session again and cuts off its late requests, so a late refresh cannot sign the device back in or sign out the next person. The Supabase client must keep using the guard's `storage` and `fetch`, and `AUTH_STORAGE_KEY` must stay the supabase-js default. A budget amount that was not saved when signing out stays in `batchflow:unsavedBudget:<user id>` and is saved at that user's next sign-in.

**A temporary Supabase error is not a sign-out** - supabase-js deletes the session when a token refresh fails with a 500 or a rate limit, so the guard's `fetch` reports those as 503, which it retries. If the session can't be refreshed within 5 seconds of opening the app, `cantConnect` is true and `CantConnect.jsx` shows instead of the sign-in page. It reloads every 5 seconds, and goes away by itself when a refresh works.

**Request access is off** - `REQUEST_ACCESS_ENABLED = false` in `src/config.js`, because the apps are for personal use for now. While it is off, nothing in the app may invite people to request access or call the app invite-only: the sign-in page says sign-ups are closed and points to the demo, and the demo banner links to batch-apps.com as "See more at batch-apps.com". Set it to `true` to bring back the original wording. The admin invite tools do not depend on it.

**Edge Functions** (`supabase/functions/`) - the admin functions (`admin-invite`, `admin-list-users`, `admin-revoke`, `refresh-demo-data`) run on Deno, always return HTTP 200 with a JSON body (`{ error: string }` or the success payload), include a top-level try/catch, and verify the caller JWT using `adminClient.auth.getUser(token)` before checking the admin email. `verify_jwt = false` is set in `supabase/config.toml` so the Supabase gateway does not reject requests before function code runs. Deploy with `supabase functions deploy <name>`. `demo-login` is the exception to the JWT check, because its callers are signed out (see Demo sign-in).

**Demo mode (read-only)** - `isDemoMode` in `AuthContext` is true when `user.id === VITE_DEMO_USER_ID`. `AppContext` re-exports it as `readOnly` and every mutation short-circuits through an internal `blocked()` guard, so a stray call is a silent no-op rather than a thrown error. Views read `readOnly` from `useApp()` and disable their controls using the helpers in `components/common/ReadOnly.jsx` (`disabledCls`, `readOnlyProps`) - keep controls visible and disabled with a reason, never silently hidden or left enabled to fail. **When adding a new mutation to `AppContext`, add the `if (blocked()) return` guard**; the UI layer alone is not sufficient. Server-side, `demo_read_only` triggers on all seven data tables reject any write where `auth.uid()` is the demo user; service-role and pg_cron callers have a NULL `auth.uid()` and are unaffected.

**Demo sign-in** - the "Try a live demo" button (shown when `VITE_DEMO_USER_ID` is set) calls the `demo-login` Edge Function, which creates a magic-link token for the demo account with the service role and returns only `{ token_hash }`. `signInAsDemo` exchanges it with `verifyOtp`, and retries once with a new token if the exchange fails. Never put the demo email or a demo password in `src/` or in a `VITE_` variable. The function refuses to return a token for any user id except the demo user, never reads the request body, and must never log the token. It returns 403 unless the Origin header is `https://batchflow.batch-apps.com` or `http://localhost:5173`, so the demo button does not work on Vercel preview URLs or another dev port; every other failure is HTTP 200 with a generic `{ error }`. The function must be deployed before an app version that calls it. `node --env-file=.env scripts/check-demo-readonly.mjs` signs in the same way and confirms the database refuses a demo write.

**Demo data generation** - `supabase/demo_data.sql` (run manually in the SQL editor) defines `ensure_demo_data()`, which keeps a rolling trailing window of 13 months ending at the current month and prunes past 18. It is idempotent: `demo_generate_month()` skips any month that already has transactions, so re-running only backfills gaps. Structure (categories, subcategories, recurring rules) is created once with stable IDs so history stays intact. A pg_cron job `demo-monthly-topup` runs it at 03:00 UTC on the 1st; the admin panel in Settings can trigger it on demand via the `refresh-demo-data` Edge Function. This replaced an older nightly wipe-and-reseed (`reset_demo_data()` / the `reset-demo-data` job), both of which are dropped by the script. Because the demo account cannot write, `generateRecurringInstances` is blocked for it and the current month's pending recurring rows are materialised by the SQL instead.

**`budgetUtils.js`** - pure functions for spending totals and progress. `getCategorySpent` / `getSubcategorySpent` handle both flat and split transactions. `getProgressStatus(spent, planned, type)` accepts `'income'|'expense'`; yellow threshold is 50% for both. Expense: green -> yellow (50%) -> red (strictly over). Income: neutral -> yellow (50%) -> green (100%).

**Over-budget rule** - the only condition that triggers red or an "over" flag anywhere in the app is `spent - planned > 0.01`. Never use raw `>` without the 0.01 guard. At-budget (spent === planned, including floating-point near-equals) must always be treated as fully on-budget, not over.

**Budget writes** show immediately and save in the background. `budgets` is the saved budgets (`savedBudgetsRef`) with the unsaved edits on top (`utils/budgetEdits.js`), so a failed save falls back to the saved amount without touching a newer edit. All budget writes go through one queue (`utils/saveQueue.js`), so they never overlap and the last value typed wins. An amount is an UPDATE, then an INSERT if no row matched, then an UPDATE again on a unique violation; never delete first, and never upsert, because the unique indexes are partial. Unsaved edits are kept in `batchflow:unsavedBudget:<user id>` until confirmed and are saved on the next load if the app was closed in the middle. `copyBudget` calls `public.copy_budget` (`supabase/copy_budget.sql`), which replaces the target month in one transaction and must be deployed before the app.

**Default category seeding** - `seedDefaults()` in AppContext runs only when `catRows.length === 0` after `loadAll()`. It performs a fresh count query against the database before inserting to prevent duplicate seeding if `loadAll()` is called twice concurrently (which can happen during the invite redirect).

**Routing** - `App.jsx` -> if `user && needsPasswordSetup` shows `SetPassword`; if `user` shows `AppRoutes` (nested under `<Layout />`); otherwise shows `Auth`. Routes: Dashboard / Budget / Transactions / Analytics / Calendar / Categories / Settings.

**PWA** - configured via `vite-plugin-pwa` in `vite.config.js`. `injectRegister: null` - registration is handled entirely by `UpdateNotifier.jsx` so the app controls the reload/toast sequence. `skipWaiting` and `clientsClaim` are both enabled; `cleanupOutdatedCaches` removes stale caches on every update. `UpdateNotifier.jsx` also calls `registration.update()` on `visibilitychange` (iOS re-open) and on an hourly interval for long-running desktop sessions.

**Theme** - dark/light only (no system option). Stored in `batchflow:theme` localStorage key. Default is dark. An inline `<script>` in `index.html` applies `.dark` to `<html>` before React mounts to prevent flash on the login screen.

**Real-time** - `AppContext.jsx` maintains a Supabase `postgres_changes` subscription on the `transactions` table. INSERT events deduplicate against optimistic state; UPDATE overwrites with server data; DELETE filters from state. This keeps all open tabs in sync.

**Pending transactions** - transactions have `isPending` and `scheduledDate` fields. Pending recurring instances are hidden until 1 day before `scheduledDate`. `isVisiblePending(t, tomorrowStr)` is a shared helper used in Dashboard and Transactions. Confirming a pending transaction shows a 5-second undo toast.

**Recurring rules** - stored in `recurring_rules` table. `generateRecurringInstances(monthKey)` in AppContext creates pending transaction instances for the current month, for the dates listed by `getMissingOccurrences`. A date is filled by a row with that rule id and `scheduledDate`, so a transaction that becomes recurring must save a `scheduledDate`: `getScheduledDateForRule(rule, date)` gives the rule's nearest occurrence in the same month, or the transaction date if there is none. `updateTransaction` writes `scheduledDate` only when it is provided. Turning recurring off unlinks a payment but keeps its `scheduledDate`, so it still fills that date for one rule while its type, merchant, category and subcategory match the rule. If the rule cannot be created the modal saves nothing; if the transaction then fails to save, the modal removes the new rule. Editing a rule never rewrites history: confirmed rows keep their amount, type, category, subcategory and notes whatever their date, and only take the merchant name (a rule with no merchant leaves them alone; confirmed splits are included). `getRuleFieldsForRow(rule, isPending)` in `recurringUtils.js` decides this. `updateRecurringRule` saves the rule, deletes its pending rows in every month, re-reads transactions, regenerates the viewed month from that fresh data (never from the refs, which may still hold the deleted rows), and updates the merchant on confirmed rows last. It stops at the first error, shows the save error, reloads rules and transactions and returns null; on success it returns `{ rule, pendingRows }`. Pending rows in other months regenerate when that month is opened. A rule with no category (its category was deleted) is skipped by the generator, because the database refuses a payment without one and would reject the whole batch; the Recurring page shows that it needs a category. `TransactionModal` sends the rule only the fields changed in the form, and never a note from a confirmed transaction (`mergeRuleEdit`), and because regenerated rows have new ids it applies an edit of a pending row to the new row with the same `scheduledDate`, or shows the save as failed if there is none.

**Calendar** - `Calendar.jsx` shows all income for the month: recurring instances (`t.recurringRuleId !== null`) and confirmed one-time income (`!t.isPending`). Cash flow projects running daily balance using this same income set plus all confirmed expense transactions.

**Analytics** - four-tab layout (This Month / Trends / Subcategories / Activity). All charts use confirmed-only transactions (`!t.isPending`). This Month tab: donut with Actual/Planned toggle and $ vs % toggle; Planned vs Actual bar with subcategory drill-down on click; Budget Efficiency Score with SVG gauge. Trends tab: date range selector, income vs expenses line, savings rate bar, per-category line with toggleable category chips, monthly summary table. Subcategories tab: spending treemap (flat category blocks; click to zoom into subcategories with breadcrumb back-navigation), sortable breakdown table with planned/actual/remaining/% of total/txn count columns and independent category filter, 12-month trend line for any selected subcategory. Activity tab: transaction volume bar, day-of-week frequency bar, average transaction size by category.

**Filter persistence** - all Analytics filter and slicer state (tab, date ranges, toggles, category filters, sort state) is persisted in `batchflow:analyticsFilters` in localStorage and lifted to the `Analytics` root component. State survives page navigation and is never reset by tab switches. A Reset Filters button appears only when any filter differs from its default. On reset, default date ranges are always computed as 12 months back from `currentMonth` (not hardcoded to today). `zoomedCatId` and `selectedSubId` in SubcategoriesView are intentionally local (ephemeral drill-down UI, not persisted).

**Split transactions** - `categoryId: null` on the top-level object signals a split; `splits[]` holds `{ categoryId, subcategoryId, amount }`. Any count or filter query must check `t.splits ? t.splits.some(...) : t.categoryId === ...`.

**`refreshTransactions`** - a useCallback in AppContext that re-fetches all transactions from Supabase and replaces local state. Returns the fetched transactions, or null on error. Called on Dashboard mount and during recurring rule updates.

## Database Schema
Every table has `user_id`; RLS policies enforce per-user isolation server-side. **Schema changes must be done manually in the Supabase SQL editor - never from app code.**

```
categories         - id, user_id, name, type ('income'|'expense'), color, sort_order
subcategories      - id, category_id, user_id, name, sort_order
transactions       - id, user_id, date, amount, type, merchant, notes, is_split,
                     is_pending, scheduled_date, category_id, subcategory_id, recurring_rule_id
transaction_splits - id, transaction_id, category_id, subcategory_id, amount
budget_plans       - id, user_id, month_key (YYYY-MM), category_id, subcategory_id, planned_amount
recurring_rules    - id, user_id, name, amount, type, category_id, subcategory_id,
                     frequency, start_date, end_date
```

Cascade deletes: category -> subcategories + budget_plans; transaction -> splits; subcategory -> budget_plans.

Set to null on delete: transactions and recurring_rules lose a deleted category_id or subcategory_id; transaction_splits lose a deleted subcategory_id. `transactions_split_check` requires a category on every non-split transaction and `transaction_splits.category_id` is ON DELETE RESTRICT, so a category used by any transaction or split cannot be deleted. The app also refuses to delete one that a recurring rule uses (`utils/categoryUsage.js`).

## Data Model (app-side camelCase)
```js
// Category
{ id, name, type: 'income'|'expense', color, subcategories: [{ id, name }] }

// Transaction (flat)
{ id, date, amount, type, categoryId, subcategoryId, merchant, notes,
  isPending, scheduledDate, recurringRuleId }

// Transaction (split) - categoryId: null signals split
{ id, date, amount, type, merchant, notes, categoryId: null, subcategoryId: null,
  isPending, scheduledDate, recurringRuleId,
  splits: [{ categoryId, subcategoryId, amount }, ...] }

// Recurring rule
{ id, name, amount, type, categoryId, subcategoryId, frequency, startDate, endDate }

// Budgets map
{ [monthKey]: { planned: { [categoryId]: number }, subcategoryPlanned: { [subcategoryId]: number } } }
```

## Design Guidelines
- Clean and modern, mobile-friendly; sidebar nav, card-based layouts
- **Mobile is the primary target.** Verify layouts at 390px and 360px viewport widths. No page may scroll horizontally at those widths; put wide tables in an `overflow-x-auto` container instead.
- **Currency must never wrap.** Render signed amounts with `formatSignedCurrency(amount, type)` (one unbreakable string) rather than a separate `+`/`−` next to `formatCurrency`, and put `whitespace-nowrap tabular-nums` on the element. `formatCurrency` already converts internal spaces to non-breaking spaces.
- Row layouts: give the text column `min-w-0` and the amount `flex-shrink-0`, otherwise the amount squeezes the label to nothing.
- Icon buttons need ≥30px tap targets on touch: `p-2 sm:p-1.5`.
- Progress bar colors: **Expense** green -> yellow (50%) -> red (strictly over budget); **Income** neutral -> yellow (50%) -> green (100%)
- "received" label for income, "spent" for expense
- Floating-point guard: use `Math.abs(val) < 0.01` for zero checks; use `spent - planned > 0.01` for "over budget" check

## Code Style
- PascalCase components, camelCase functions/variables
- Functional components with hooks only
- No emojis in code or output
- Keep changes minimal - no refactoring beyond what's asked
- Never commit or push; user handles all git operations
