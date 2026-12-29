import { createContext, useContext, useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { supabase, sessionGuard } from '../lib/supabase'
import { useAuth } from './AuthContext'
import { useErrorToast } from './ToastContext'
import { defaultCategories } from '../data/defaultCategories'
import { getMonthKey } from '../utils/formatters'
import { loadData, saveData, removeData } from '../utils/storage'
import { getMissingOccurrences, getRuleFieldsForRow } from '../utils/recurringUtils'
import { fetchAll } from '../utils/fetchAll'
import { FRESH_READ_HEADER } from '../utils/freshRead'
import { isNoReply, saveErrorText, NO_ROW_ERROR } from '../utils/saveErrors'
import { createSaveQueue } from '../utils/saveQueue'
import { reorder } from '../utils/reorder'
import {
  editKey, makeEdit, applyEdits, withAmount, isSameAmount, getUnfinishedEdits,
} from '../utils/budgetEdits'
import { TABLES, COLUMNS, buildBackupV2, validateBackup, convertV1ToV2, remapIds } from '../utils/backup'

const AppContext = createContext(null)

// ── Backup helpers ───────────────────────────────────────────────────────────

// One raw-row query per backup table, naming the contract columns and ordered by
// id so fetchAll pages are stable. transaction_splits has no user_id, so it is
// scoped through its parent transaction (RLS enforces the same server-side).
function backupQuery(table, userId) {
  const cols = COLUMNS[table].join(', ')
  if (table === 'transaction_splits') {
    return supabase.from(table)
      .select(`${cols}, transactions!inner(user_id)`)
      .eq('transactions.user_id', userId)
      .order('id')
  }
  return supabase.from(table).select(cols).eq('user_id', userId).order('id')
}

// ── Data mappers ─────────────────────────────────────────────────────────────
// Convert DB snake_case rows → app camelCase objects

function dbToCategory(row, allSubRows) {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    color: row.color,
    subcategories: allSubRows
      .filter(s => s.category_id === row.id)
      .sort((a, b) => a.sort_order - b.sort_order)
      .map(s => ({ id: s.id, name: s.name })),
  }
}

// A transaction counts as split only when it actually carries split rows.
// `is_split` alone is not trusted: a row flagged as split with zero rows in
// transaction_splits is invalid data, and every consumer of `t.splits` assumes a
// non-empty array (`t.splits[0]`, "N categories", the sub-row map). Deriving the
// shape from the rows instead of the flag means a bad flag degrades that one
// transaction to an uncategorised row rather than throwing during render.
export function isSplitPayload(categoryId, splits) {
  return categoryId === null && Array.isArray(splits) && splits.length > 0
}

function dbToTransaction(row) {
  const base = {
    id: row.id,
    date: row.date,
    amount: parseFloat(row.amount),
    type: row.type,
    merchant: row.merchant ?? '',
    notes: row.notes ?? '',
    recurringRuleId: row.recurring_rule_id ?? null,
    isPending: row.is_pending ?? false,
    scheduledDate: row.scheduled_date ?? null,
  }
  // Drop malformed split rows so downstream `.map()` / `.find()` never sees a hole
  const splitRows = (row.transaction_splits ?? []).filter(s => s && s.category_id)
  if (row.is_split && splitRows.length > 0) {
    return {
      ...base,
      categoryId: null,
      subcategoryId: null,
      splits: splitRows.map(s => ({
        categoryId: s.category_id,
        subcategoryId: s.subcategory_id ?? null,
        amount: parseFloat(s.amount),
      })),
    }
  }
  if (row.is_split) {
    // Invalid: flagged split, no usable rows. Render it as a flat (uncategorised)
    // transaction and surface it so the underlying row can be repaired.
    console.warn(
      `Transaction ${row.id} has is_split = true but no split rows — treating as uncategorised.`
    )
  }
  return {
    ...base,
    categoryId: row.category_id ?? null,
    subcategoryId: row.subcategory_id ?? null,
  }
}

function dbToRecurringRule(row) {
  return {
    id: row.id,
    label: row.label ?? '',
    amount: parseFloat(row.amount),
    type: row.type,
    frequency: row.frequency,
    startDate: row.start_date,
    endDate: row.end_date ?? null,
    merchant: row.merchant ?? '',
    notes: row.notes ?? '',
    categoryId: row.category_id ?? null,
    subcategoryId: row.subcategory_id ?? null,
    isPaused: row.is_paused ?? false,
    createdAt: row.created_at,
  }
}

function dbToPaycheckPlan(row) {
  return {
    id: row.id,
    monthKey: row.month_key,
    date: row.date,
    amount: parseFloat(row.amount),
    label: row.label ?? 'Paycheck',
    createdAt: row.created_at,
  }
}

// Build the full multi-month budgets map from all budget_plan rows
function dbToBudgets(planRows) {
  const budgets = {}
  for (const row of planRows) {
    if (!budgets[row.month_key]) {
      budgets[row.month_key] = { planned: {}, subcategoryPlanned: {} }
    }
    if (row.category_id) {
      budgets[row.month_key].planned[row.category_id] = parseFloat(row.planned_amount)
    } else {
      budgets[row.month_key].subcategoryPlanned[row.subcategory_id] = parseFloat(row.planned_amount)
    }
  }
  return budgets
}

// ── Reads and writes shared by several mutations ─────────────────────────────

// Makes a query skip the service worker's offline copy. For reloads after a failed save.
const freshRead = (query) => query.setHeader(FRESH_READ_HEADER, '1')

// Inserts one row with an id made here. If no reply arrives the row may still have been
// saved, so it is looked up by that id before the insert counts as failed. Otherwise a
// retry would add it twice. Returns { data, error } like .select().single().
async function insertRow(table, row) {
  const id = crypto.randomUUID()
  const { data, error } = await supabase.from(table).insert({ id, ...row }).select().single()
  if (!isNoReply(error)) return { data, error }
  const { data: found } = await freshRead(supabase.from(table).select('*').eq('id', id))
  return found?.length > 0 ? { data: found[0], error: null } : { data: null, error }
}

// Runs an update and treats "no row matched" as an error. The query must not have a
// .select() yet. Returns { error, ids } with the ids of the rows it changed.
async function updateRows(query) {
  const { data, error } = await query.select('id')
  if (error) return { error, ids: [] }
  return { error: data.length > 0 ? null : NO_ROW_ERROR, ids: data.map(r => r.id) }
}

const budgetAmountColumn = (edit) => (edit.kind === 'category' ? 'category_id' : 'subcategory_id')

// Saves one planned amount without ever deleting it first. Upsert is not possible
// because the unique indexes on budget_plans are partial. Returns the error, or null.
async function writeBudgetAmount(userId, edit) {
  const update = () => supabase.from('budget_plans')
    .update({ planned_amount: edit.amount })
    .eq('user_id', userId).eq('month_key', edit.monthKey).eq(budgetAmountColumn(edit), edit.id)
    .select('id')

  const first = await update()
  if (first.error) return first.error
  if (first.data.length > 0) return null

  const { error } = await supabase.from('budget_plans').insert({
    user_id: userId,
    month_key: edit.monthKey,
    category_id: null,
    subcategory_id: null,
    [budgetAmountColumn(edit)]: edit.id,
    planned_amount: edit.amount,
  })
  if (error?.code !== '23505') return error ?? null

  // Unique violation: another tab or device added the row in the meantime
  const second = await update()
  if (second.error) return second.error
  return second.data.length > 0 ? null : NO_ROW_ERROR
}

// Returns the saved amount, null when there is none, or undefined if it can't be read
async function readBudgetAmount(userId, edit) {
  const { data, error } = await freshRead(supabase.from('budget_plans')
    .select('planned_amount')
    .eq('user_id', userId).eq('month_key', edit.monthKey).eq(budgetAmountColumn(edit), edit.id))
  if (error) return undefined
  return data.length > 0 ? parseFloat(data[0].planned_amount) : null
}

// Applies one saved or unsaved order: of the subcategories in `categoryId`, or of the
// categories themselves when that is null
function applyOrder(categories, { categoryId, ids }) {
  if (!categoryId) return reorder(categories, ids)
  return categories.map(c =>
    c.id === categoryId ? { ...c, subcategories: reorder(c.subcategories, ids) } : c)
}

// ── Provider ──────────────────────────────────────────────────────────────────

export function AppProvider({ children }) {
  const { user, isDemoMode } = useAuth()

  // ── Read-only mode ───────────────────────────────────────────────────────────
  // The demo account is fully read-only. Every mutation below short-circuits via
  // `blocked()` so a stray call can never reach Supabase (where a database trigger
  // rejects it anyway). The UI disables the corresponding controls, so this layer
  // exists to make an accidental write a silent no-op rather than a thrown error.
  const readOnly = isDemoMode
  const readOnlyRef = useRef(readOnly)
  useEffect(() => { readOnlyRef.current = readOnly }, [readOnly])
  const blocked = () => readOnlyRef.current

  // ── Failed saves ─────────────────────────────────────────────────────────────
  // Every mutation ends a failure here: the raw error goes to the console, the user
  // sees one plain message, and the caller gets false. `action` keeps repeats of the
  // same failure to one message. `quiet` is for callers that show their own message.
  // `reload` re-reads what the save touched, so the screen shows what is really saved.
  // `text` replaces the standard message. `partial` means some steps were saved, so the user must know if that reload fails.
  const { showError } = useErrorToast()
  const failSave = useCallback(async (action, problem, error, { quiet = false, reload, partial = false, text } = {}) => {
    console.error(`${problem}:`, error)
    if (!quiet) showError(action, text ?? saveErrorText(problem, error))
    if (reload && !(await reload()) && partial && !quiet) {
      showError(action, `${problem} completely. Reload the page when you're back online to see what was saved.`)
    }
    return false
  }, [showError])

  // currentMonth is UI state only — persisted in localStorage, not Supabase
  const [currentMonth, setCurrentMonthState] = useState(
    () => loadData('currentMonth', getMonthKey())
  )
  const [categories, setCategories] = useState([])
  const [transactions, setTransactions] = useState([])
  const [budgets, setBudgets] = useState({})
  const [recurringRules, setRecurringRules] = useState([])
  const [paycheckPlans, setPaycheckPlans] = useState([])
  const [loading, setLoading] = useState(true)

  // ── Theme ─────────────────────────────────────────────────────────────────────
  const [theme, setThemeState] = useState(() => {
    const t = loadData('theme', 'dark')
    return t === 'system' ? 'dark' : t
  })

  // Theme is a view preference, so read-only accounts may still change it — but the
  // change stays local rather than being persisted to the shared demo user record.
  // A failed save is console only: the choice still applies on this device, and
  // `themeUnsaved` makes the next load try again instead of letting the older theme
  // stored in the account replace it.
  const themeSaveId = useRef(0)
  const setTheme = useCallback(async (newTheme) => {
    setThemeState(newTheme)
    saveData('theme', newTheme)
    if (readOnlyRef.current || !user) return
    const saveId = ++themeSaveId.current
    saveData('themeUnsaved', user.id)
    const { error } = await supabase.auth.updateUser({ data: { theme: newTheme } })
      .catch(err => ({ error: err }))
    if (error) console.error('Failed to save the theme to the account:', error)
    else if (saveId === themeSaveId.current) removeData('themeUnsaved')
  }, [user])

  // Apply/remove .dark class on <html> and update PWA theme-color meta tags
  useEffect(() => {
    const root = document.documentElement
    const dark = theme === 'dark'
    if (dark) {
      root.classList.add('dark')
    } else {
      root.classList.remove('dark')
    }
    const lightMeta = document.querySelector('meta[name="theme-color"][media="(prefers-color-scheme: light)"]')
    const darkMeta = document.querySelector('meta[name="theme-color"][media="(prefers-color-scheme: dark)"]')
    if (lightMeta) lightMeta.content = dark ? '#0f172a' : '#4f46e5'
    if (darkMeta) darkMeta.content = dark ? '#0f172a' : '#4f46e5'
  }, [theme])

  // Sync theme from Supabase user metadata on login
  useEffect(() => {
    if (!user) return
    const local = loadData('theme', 'dark')
    if (loadData('themeUnsaved') === user.id) {
      setTheme(local)
      return
    }
    const remoteTheme = user.user_metadata?.theme
    if (remoteTheme && remoteTheme !== 'system' && remoteTheme !== local) {
      setThemeState(remoteTheme)
      saveData('theme', remoteTheme)
    }
  }, [user?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  const isDark = theme === 'dark'

  // ── Budget state ─────────────────────────────────────────────────────────────
  // See the Budgets section below for how these work together.

  const userIdRef = useRef(null)
  useEffect(() => { userIdRef.current = user?.id ?? null }, [user?.id])

  const savedBudgetsRef = useRef({})        // what the database holds, as far as we know
  const budgetEditsRef = useRef(new Map())  // edits that are not saved yet
  const budgetQueueRef = useRef(null)
  budgetQueueRef.current ??= createSaveQueue()

  const showBudgets = useCallback((userId) => {
    if (userIdRef.current !== userId) return
    const edits = [...budgetEditsRef.current.values()]
    if (edits.length > 0) saveData(`unsavedBudget:${userId}`, edits)
    else removeData(`unsavedBudget:${userId}`)
    setBudgets(applyEdits(savedBudgetsRef.current, edits))
  }, [])

  // Replaces one month of the saved budgets, or removes it when `month` is undefined
  const setSavedMonth = useCallback((userId, monthKey, month) => {
    if (userIdRef.current !== userId) return
    const next = { ...savedBudgetsRef.current }
    if (month) next[monthKey] = month
    else delete next[monthKey]
    savedBudgetsRef.current = next
    showBudgets(userId)
  }, [showBudgets])

  // True from the moment the page starts to close until it is shown again
  const leavingRef = useRef(false)
  useEffect(() => {
    const leave = () => { leavingRef.current = true }
    const stay = () => { leavingRef.current = false }
    window.addEventListener('beforeunload', leave)
    window.addEventListener('pagehide', leave)
    window.addEventListener('pageshow', stay)
    return () => {
      window.removeEventListener('beforeunload', leave)
      window.removeEventListener('pagehide', leave)
      window.removeEventListener('pageshow', stay)
    }
  }, [])

  // ── Reloads after a failed save ──────────────────────────────────────────────
  // Each one replaces part of the local state with what the database really holds.
  // They return true, or false when the read failed and nothing was changed.

  const reloadBudgets = useCallback(async () => {
    const { data, error } = await fetchAll(() => freshRead(supabase
      .from('budget_plans').select('*').eq('user_id', user.id).order('month_key').order('id')))
    if (error) { console.error('Failed to reload budgets:', error); return false }
    if (userIdRef.current !== user.id) return false
    savedBudgetsRef.current = dbToBudgets(data)
    showBudgets(user.id)
    return true
  }, [user, showBudgets])

  const orderEditsRef = useRef(new Map()) // category and subcategory moves not saved yet
  const orderQueueRef = useRef(null)
  orderQueueRef.current ??= createSaveQueue()

  const reloadCategories = useCallback(async () => {
    const [cats, subs] = await Promise.all(['categories', 'subcategories'].map(table =>
      fetchAll(() => freshRead(supabase
        .from(table).select('*').eq('user_id', user.id).order('sort_order').order('id')))))
    if (cats.error || subs.error) {
      console.error('Failed to reload categories:', cats.error ?? subs.error)
      return false
    }
    const loaded = cats.data.map(row => dbToCategory(row, subs.data))
    setCategories([...orderEditsRef.current.values()].reduce(applyOrder, loaded))
    return true
  }, [user])

  const reloadRecurringRules = useCallback(async () => {
    const { data, error } = await fetchAll(() => freshRead(supabase
      .from('recurring_rules').select('*').eq('user_id', user.id).order('created_at').order('id')))
    if (error) { console.error('Failed to reload recurring rules:', error); return false }
    setRecurringRules(data.map(dbToRecurringRule))
    return true
  }, [user])

  const reloadPaycheckPlans = useCallback(async () => {
    const { data, error } = await fetchAll(() => freshRead(supabase
      .from('paycheck_plans').select('*').eq('user_id', user.id).order('date').order('id')))
    if (error) { console.error('Failed to reload paycheck plans:', error); return false }
    setPaycheckPlans(data.map(dbToPaycheckPlan))
    return true
  }, [user])

  // ── refreshTransactions ──────────────────────────────────────────────────────
  // Re-fetches all transactions from Supabase and replaces local state.
  // Called by the Dashboard on mount to guarantee fresh data.
  // `fresh` skips the offline copy, for reloads after a failed save.
  // Returns the fetched transactions, or null if the query failed.

  const refreshTransactions = useCallback(async ({ fresh: skipOfflineCopy = false } = {}) => {
    if (!user) return null
    const { data: txRows, error } = await fetchAll(() => {
      const query = supabase
        .from('transactions')
        .select('*, transaction_splits(*)')
        .eq('user_id', user.id)
        .order('date', { ascending: false })
        .order('id')
      return skipOfflineCopy ? freshRead(query) : query
    })
    if (error) { console.error('refreshTransactions query error:', error); return null }
    const fresh = txRows.map(dbToTransaction)
    setTransactions(fresh)
    return fresh
  }, [user?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  // ── Real-time subscription ────────────────────────────────────────────────────
  // Listen for INSERT / UPDATE / DELETE on `transactions` so all open pages
  // (Dashboard, Transactions, Analytics, Calendar) stay in sync automatically.

  useEffect(() => {
    if (!user) return

    const channel = supabase
      .channel(`transactions:${user.id}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'transactions' },
        async (payload) => {
          const { eventType, new: newRow, old: oldRow } = payload

          if (eventType === 'DELETE') {
            setTransactions(prev => prev.filter(t => t.id !== oldRow.id))
            return
          }

          // INSERT or UPDATE: re-fetch the full row (with splits) from DB
          const { data } = await supabase
            .from('transactions')
            .select('*, transaction_splits(*)')
            .eq('id', newRow.id)
            .single()

          if (!data || data.user_id !== user.id) return
          const txn = dbToTransaction(data)

          if (eventType === 'INSERT') {
            // Deduplicate: our own mutations already update local state optimistically
            setTransactions(prev =>
              prev.some(t => t.id === txn.id) ? prev : [txn, ...prev]
            )
          } else {
            // UPDATE: overwrite with authoritative server data
            setTransactions(prev =>
              prev.some(t => t.id === txn.id)
                ? prev.map(t => t.id === txn.id ? txn : t)
                : prev
            )
          }
        }
      )
      .subscribe()

    return () => { supabase.removeChannel(channel) }
  }, [user?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  const reloadTransactions = useCallback(
    async () => (await refreshTransactions({ fresh: true })) !== null, [refreshTransactions])

  const reloadRulesAndTransactions = useCallback(async () => {
    const results = await Promise.all([reloadRecurringRules(), reloadTransactions()])
    return results.every(Boolean)
  }, [reloadRecurringRules, reloadTransactions])

  // Refs so callbacks can read latest state without stale closures
  const transactionsRef = useRef(transactions)
  useEffect(() => { transactionsRef.current = transactions }, [transactions])

  const recurringRulesRef = useRef(recurringRules)
  useEffect(() => { recurringRulesRef.current = recurringRules }, [recurringRules])

  const currentMonthRef = useRef(currentMonth)
  useEffect(() => { currentMonthRef.current = currentMonth }, [currentMonth])

  // ── Recurring instance generation ────────────────────────────────────────────
  // Generates pending transaction instances for a month from active recurring rules.
  // txnsOverride / rulesOverride are used when calling right after loadAll() or a rule
  // edit, before refs are updated with the freshly fetched data.
  // onlyRuleId limits the inserts to one rule; the others are still matched first, so
  // an unlinked payment that already stands in for one of them is not used twice.
  // A failure is console only: this runs in the background, and the next load or month
  // change tries again.
  // Returns { rows, error }: the instances it created, and any insert error.

  const generateRecurringInstances = useCallback(async (monthKey, txnsOverride, rulesOverride, onlyRuleId) => {
    // Read-only accounts never write instances — their pending rows are pre-seeded server-side
    if (!user || blocked()) return { rows: [], error: null }
    const rules = rulesOverride ?? recurringRulesRef.current
    const currentTxns = txnsOverride ?? transactionsRef.current

    // A rule whose category was deleted is skipped. The database refuses a payment with
    // no category, and that would reject the payments of every other rule with it.
    const activeRules = rules.filter(r => !r.isPaused && r.categoryId)
    if (activeRules.length === 0) return { rows: [], error: null }

    const toInsert = getMissingOccurrences(activeRules, currentTxns, monthKey)
      .filter(({ rule }) => !onlyRuleId || rule.id === onlyRuleId)
      .map(({ rule, date }) => ({
        user_id: user.id,
        date,
        scheduled_date: date,
        ...getRuleFieldsForRow(rule, true),
        is_split: false,
        recurring_rule_id: rule.id,
        is_pending: true,
      }))

    if (toInsert.length === 0) return { rows: [], error: null }

    const { data: inserted, error } = await supabase
      .from('transactions')
      .insert(toInsert)
      .select('*, transaction_splits(*)')

    if (error) {
      // 23505 = unique_violation — instances already exist (race condition safety net)
      if (error.code !== '23505') {
        console.error('Failed to generate recurring instances:', error)
      } else if (!onlyRuleId) {
        await refreshTransactions() // show the ones another tab created
      }
      return { rows: [], error }
    }

    const rows = (inserted ?? []).map(dbToTransaction)
    if (rows.length > 0) {
      setTransactions(prev => {
        const existingIds = new Set(prev.map(t => t.id))
        const newOnes = rows.filter(t => !existingIds.has(t.id))
        return newOnes.length > 0 ? [...newOnes, ...prev] : prev
      })
    }
    return { rows, error: null }
  }, [user, refreshTransactions]) // eslint-disable-line react-hooks/exhaustive-deps

  // ── Initial load ────────────────────────────────────────────────────────────

  useEffect(() => {
    if (!user) {
      // Logged out — clear all data
      setCategories([])
      setTransactions([])
      savedBudgetsRef.current = {}
      budgetEditsRef.current.clear()
      orderEditsRef.current.clear()
      setBudgets({})
      setRecurringRules([])
      setPaycheckPlans([])
      setLoading(false)
      return
    }

    setLoading(true)

    // Runs once, for a new account. If it fails nothing is left behind, so the next load
    // still finds an empty account and tries again.
    async function seedDefaults() {
      const fail = (error) => failSave('seed-categories', "Couldn't set up your starter categories", error, {
        text: "Couldn't set up your starter categories. Reload the page to try again.",
      })
      // Fresh count check right before inserting. This guards against the race
      // where loadAll() fires twice concurrently (e.g. during the invite redirect
      // when both getSession() and onAuthStateChange resolve for the same new user)
      // and both calls see catRows.length === 0 before either finishes inserting.
      const { count, error: countErr } = await supabase
        .from('categories')
        .select('*', { count: 'exact', head: true })
        .eq('user_id', user.id)
      if (countErr) { fail(countErr); return [] }
      if (count > 0) return []

      // IMPORTANT: do NOT pass `id` here. defaultCategories uses plain string IDs
      // like 'income' and 'housing' which are not valid UUIDs. The DB schema uses
      // `id uuid PRIMARY KEY`, so inserting those strings would fail with:
      //   "invalid input syntax for type uuid: "income""
      // Let Postgres generate UUIDs and map them back by name.
      const catInserts = defaultCategories.map((c, i) => ({
        user_id: user.id,
        name: c.name,
        type: c.type,
        color: c.color ?? '#6366f1',
        sort_order: i,
      }))
      const { data: insertedCats, error: catErr } = await supabase
        .from('categories').insert(catInserts).select()
      if (catErr) { fail(catErr); return [] }

      // Map original string key → DB-generated UUID so subcategory rows can
      // reference the correct parent.
      const catIdMap = {}
      defaultCategories.forEach(c => {
        const dbRow = insertedCats.find(row => row.name === c.name)
        if (dbRow) catIdMap[c.id] = dbRow.id
      })

      const subInserts = defaultCategories.flatMap(c =>
        (c.subcategories ?? []).map((s, si) => ({
          // No `id` — let the DB generate a UUID
          category_id: catIdMap[c.id],   // DB UUID, not the old string key
          user_id: user.id,
          name: s.name,
          sort_order: si,
        }))
      )
      let insertedSubs = []
      if (subInserts.length > 0) {
        const { data, error: subErr } = await supabase
          .from('subcategories').insert(subInserts).select()
        if (subErr) {
          const { error: undoErr } = await supabase.from('categories').delete()
            .in('id', insertedCats.map(row => row.id)).eq('user_id', user.id)
          if (!undoErr) { fail(subErr); return [] }
          console.error('Failed to remove the starter categories again:', undoErr)
          failSave('seed-categories', "Couldn't add your starter subcategories", subErr, {
            text: "Couldn't add your starter subcategories. You can add them on the Categories page.",
          })
        }
        insertedSubs = data ?? []
      }
      return (insertedCats ?? []).map(row => dbToCategory(row, insertedSubs))
    }

    async function loadAll() {
      // Fetch all user data in parallel — no month scoping needed; Analytics needs all months
      const [
        { data: catRows,      error: catErr      },
        { data: subRows,      error: subErr      },
        { data: txRows,       error: txErr       },
        { data: planRows,     error: planErr     },
        { data: ruleRows,     error: ruleErr     },
        { data: paycheckRows, error: paycheckErr },
      ] = await Promise.all([
        fetchAll(() => supabase.from('categories')      .select('*')                      .eq('user_id', user.id).order('sort_order').order('id')),
        fetchAll(() => supabase.from('subcategories')   .select('*')                      .eq('user_id', user.id).order('sort_order').order('id')),
        fetchAll(() => supabase.from('transactions')    .select('*, transaction_splits(*)').eq('user_id', user.id).order('date', { ascending: false }).order('id')),
        fetchAll(() => supabase.from('budget_plans')    .select('*')                      .eq('user_id', user.id).order('month_key').order('id')),
        fetchAll(() => supabase.from('recurring_rules') .select('*')                      .eq('user_id', user.id).order('created_at').order('id')),
        fetchAll(() => supabase.from('paycheck_plans')  .select('*')                      .eq('user_id', user.id).order('date').order('id')),
      ])

      if (catErr || subErr || txErr || planErr || ruleErr || paycheckErr) {
        // RLS "permission denied" shows up here as an error (not empty data).
        // Empty data with no error = RLS silently filtering — check Supabase policies.
        console.error('loadAll — query errors:', { catErr, subErr, txErr, planErr, ruleErr, paycheckErr })
        setLoading(false)
        return
      }
      console.debug('loadAll — row counts:', {
        categories: catRows.length,
        subcategories: subRows.length,
        transactions: txRows.length,
        budgetPlans: planRows.length,
        recurringRules: (ruleRows ?? []).length,
        paycheckPlans: (paycheckRows ?? []).length,
      })

      // Read-only accounts never seed — an empty demo account is a data problem to
      // fix server-side, not something the client should try to write its way out of.
      const isNewAccount = catRows.length === 0 && !readOnlyRef.current
      const cats = isNewAccount
        ? await seedDefaults()
        : catRows.map(row => dbToCategory(row, subRows ?? []))

      // New accounts get dark mode by default; existing accounts keep their stored preference
      if (isNewAccount) setTheme('dark')

      const mappedTxns = (txRows ?? []).map(dbToTransaction)
      const mappedRules = (ruleRows ?? []).map(dbToRecurringRule)

      const mappedPaychecks = (paycheckRows ?? []).map(dbToPaycheckPlan)

      setCategories(cats)
      setTransactions(mappedTxns)
      // Amounts that were still being saved when the app was last closed
      const unfinished = readOnlyRef.current ? [] : getUnfinishedEdits(
        loadData(`unsavedBudget:${user.id}`, []), dbToBudgets(planRows ?? []), cats)
      savedBudgetsRef.current = dbToBudgets(planRows ?? [])
      showBudgets(user.id)
      for (const { monthKey, kind, id, amount } of unfinished) setAmountRef.current({ monthKey, kind, id, amount })
      setRecurringRules(mappedRules)
      setPaycheckPlans(mappedPaychecks)
      setLoading(false)

      // Generate pending instances for the currently viewed month.
      // Pass mapped data directly since refs haven't been updated yet.
      await generateRecurringInstances(currentMonthRef.current, mappedTxns, mappedRules)
    }

    loadAll()
  }, [user?.id]) // re-run on login / logout

  // ── setCurrentMonth ─────────────────────────────────────────────────────────

  const setCurrentMonth = useCallback((monthKey) => {
    setCurrentMonthState(monthKey)
    saveData('currentMonth', monthKey)
    // Generate pending instances for the newly selected month (uses refs for current state)
    generateRecurringInstances(monthKey)
  }, [generateRecurringInstances])

  // ── Transactions ─────────────────────────────────────────────────────────────

  // Every mutation below returns something truthy once saved, and null or false when
  // it failed. The message is already shown by then, unless `quiet` was passed.

  const addTransaction = useCallback(async (transaction, { quiet = false } = {}) => {
    if (blocked()) return null
    const fail = async (error, partial) => {
      await failSave('save-transaction', "Couldn't save the transaction", error,
        { quiet, partial, reload: reloadTransactions })
      return null
    }
    // An empty splits array is NOT a split. Writing `is_split: true` and then
    // skipping the (zero-row) splits insert is what produces a flagged split with
    // nothing to render.
    const isSplit = isSplitPayload(transaction.categoryId, transaction.splits)

    const { data: txRow, error: txErr } = await insertRow('transactions', {
      user_id: user.id,
      date: transaction.date,
      amount: transaction.amount,
      type: transaction.type,
      merchant: transaction.merchant || null,
      notes: transaction.notes || null,
      is_split: isSplit,
      category_id: isSplit ? null : transaction.categoryId,
      subcategory_id: isSplit ? null : (transaction.subcategoryId || null),
      recurring_rule_id: transaction.recurringRuleId ?? null,
      is_pending: transaction.isPending ?? false,
      scheduled_date: transaction.scheduledDate ?? null,
    })
    if (txErr) return fail(txErr)

    let splitRows = []
    if (isSplit) {
      const { data: inserted, error: splitErr } = await supabase
        .from('transaction_splits')
        .insert(transaction.splits.map(s => ({
          transaction_id: txRow.id,
          category_id: s.categoryId,
          subcategory_id: s.subcategoryId || null,
          amount: s.amount,
        })))
        .select()

      // PostgREST gives us no cross-table transaction, so the parent row and its
      // splits are two round trips. If the second one fails we must undo the first:
      // leaving the parent behind is exactly the is_split-with-no-splits state.
      if (splitErr || !inserted?.length) {
        const { error: undoErr } = await supabase
          .from('transactions').delete().eq('id', txRow.id).eq('user_id', user.id)
        if (undoErr) console.error('Failed to remove the transaction without its splits:', undoErr)
        return fail(splitErr ?? NO_ROW_ERROR, !!undoErr)
      }
      splitRows = inserted
    }

    const newTransaction = dbToTransaction({ ...txRow, transaction_splits: splitRows })
    // A realtime event may have added the row already
    setTransactions(prev => prev.some(t => t.id === newTransaction.id)
      ? prev.map(t => t.id === newTransaction.id ? newTransaction : t)
      : [newTransaction, ...prev])
    return newTransaction
  }, [user, failSave, reloadTransactions])

  // `row` is only needed for a transaction created moments ago, which transactionsRef
  // may not hold yet.
  const updateTransaction = useCallback(async (id, updates, row, { quiet = false } = {}) => {
    if (blocked()) return false
    const fail = (error, partial) =>
      failSave('save-transaction', "Couldn't save the transaction", error,
        { quiet, partial, reload: reloadTransactions })

    // Use ref so we always read the latest transactions without stale closure
    const existing = row ?? transactionsRef.current.find(t => t.id === id)
    if (!existing) return fail(NO_ROW_ERROR)

    const isSplit = isSplitPayload(updates.categoryId, updates.splits)

    const updateFields = {
      date: updates.date,
      amount: updates.amount,
      type: updates.type,
      merchant: updates.merchant || null,
      notes: updates.notes || null,
      is_split: isSplit,
      category_id: isSplit ? null : updates.categoryId,
      subcategory_id: isSplit ? null : (updates.subcategoryId || null),
    }
    // Only include recurring fields if explicitly provided in updates
    if ('recurringRuleId' in updates) {
      updateFields.recurring_rule_id = updates.recurringRuleId ?? null
    }
    if ('isPending' in updates) {
      updateFields.is_pending = updates.isPending
    }
    if ('scheduledDate' in updates) {
      updateFields.scheduled_date = updates.scheduledDate ?? null
    }

    // Ordering matters: the parent row and its splits are separate round trips with
    // no shared transaction, so each step is sequenced to never leave the row
    // flagged as a split with nothing under it, whichever step fails.
    const updateParent = () => updateRows(supabase
      .from('transactions')
      .update(updateFields)
      .eq('id', id)
      .eq('user_id', user.id)) // defense-in-depth: RLS enforces this server-side too

    let newSplitRows = []
    if (isSplit) {
      // Becoming (or staying) a split. Add the new rows, drop the old ones, then
      // update the parent — in that order the row always has at least one split
      // attached, and the parent UPDATE (which is what the realtime subscription
      // re-fetches on) only fires once the split set is already correct.
      const { data: oldRows, error: readErr } = await supabase
        .from('transaction_splits').select('id').eq('transaction_id', id)
      // Without the old ids they could not be removed, and the splits would be doubled
      if (readErr) return fail(readErr)

      const { data: inserted, error: splitErr } = await supabase
        .from('transaction_splits')
        .insert(updates.splits.map(s => ({
          transaction_id: id,
          category_id: s.categoryId,
          subcategory_id: s.subcategoryId || null,
          amount: s.amount,
        })))
        .select()
      if (splitErr || !inserted?.length) {
        return fail(splitErr ?? NO_ROW_ERROR)
      }
      newSplitRows = inserted

      const oldIds = (oldRows ?? []).map(r => r.id)
      if (oldIds.length > 0) {
        const { error: pruneErr } = await supabase
          .from('transaction_splits').delete().in('id', oldIds)
        if (pruneErr) {
          // Undo our insert rather than leave the transaction double-counted
          const { error: undoErr } = await supabase
            .from('transaction_splits').delete().in('id', inserted.map(r => r.id))
          if (undoErr) console.error('Failed to remove the new splits again:', undoErr)
          return fail(pruneErr, !!undoErr)
        }
      }

      const { error: txErr } = await updateParent()
      if (txErr) return fail(txErr, true)
    } else {
      // Becoming flat: clear the flag FIRST, then drop the rows. The reverse order
      // would leave a flagged split with no rows.
      const { error: txErr } = await updateParent()
      if (txErr) return fail(txErr)

      // Leftover split rows are not shown anywhere, but they make a backup of the
      // account impossible to restore. This always runs, so saving again clears rows
      // that an earlier failure left behind.
      const { error: splitErr } = await supabase
        .from('transaction_splits').delete().eq('transaction_id', id)
      if (splitErr) return fail(splitErr, true)
    }

    const updatedTransaction = dbToTransaction({
      id,
      user_id: user.id,
      date: updates.date,
      amount: updates.amount,
      type: updates.type,
      merchant: updates.merchant || null,
      notes: updates.notes || null,
      is_split: isSplit,
      category_id: isSplit ? null : updates.categoryId,
      subcategory_id: isSplit ? null : (updates.subcategoryId || null),
      transaction_splits: newSplitRows,
      recurring_rule_id: 'recurringRuleId' in updates ? (updates.recurringRuleId ?? null) : (existing.recurringRuleId ?? null),
      is_pending: 'isPending' in updates ? updates.isPending : (existing.isPending ?? false),
      scheduled_date: 'scheduledDate' in updates ? (updates.scheduledDate ?? null) : (existing.scheduledDate ?? null),
    })

    setTransactions(prev => prev.map(t => t.id === id ? updatedTransaction : t))
    return true
  }, [user, failSave, reloadTransactions])

  // For deletes, no matching row counts as saved: the item is already gone
  const deleteTransaction = useCallback(async (id) => {
    if (blocked()) return false
    // transaction_splits cascade-delete from the DB schema
    const { error } = await supabase.from('transactions').delete()
      .eq('id', id).eq('user_id', user.id) // defense-in-depth: RLS enforces this server-side too
    if (error) {
      return failSave('delete-transaction', "Couldn't delete the transaction", error, { reload: reloadTransactions })
    }
    setTransactions(prev => prev.filter(t => t.id !== id))
    return true
  }, [user, failSave, reloadTransactions])

  const confirmTransaction = useCallback(async (id) => {
    if (blocked()) return false
    const { error } = await updateRows(supabase
      .from('transactions')
      .update({ is_pending: false })
      .eq('id', id)
      .eq('user_id', user.id))
    if (error) {
      return failSave('confirm-transaction', "Couldn't confirm the transaction", error, { reload: reloadTransactions })
    }
    setTransactions(prev => prev.map(t => t.id === id ? { ...t, isPending: false } : t))
    return true
  }, [user, failSave, reloadTransactions])

  // Bulk confirm (isPending=false) or revert to pending (isPending=true) in one write
  const setTransactionsPending = useCallback(async (ids, isPending) => {
    if (blocked()) return false
    if (ids.length === 0) return true
    const { error, ids: savedIds } = await updateRows(supabase
      .from('transactions')
      .update({ is_pending: isPending })
      .in('id', ids)
      .eq('user_id', user.id))
    if (error) {
      const problem = isPending
        ? "Couldn't move the transactions back to pending"
        : "Couldn't confirm the transactions"
      return failSave('confirm-transaction', problem, error, { reload: reloadTransactions })
    }
    const idSet = new Set(savedIds)
    setTransactions(prev => prev.map(t => idSet.has(t.id) ? { ...t, isPending } : t))
    // Some were deleted elsewhere, so drop them from the screen too
    if (savedIds.length < ids.length) await reloadTransactions()
    return true
  }, [user, failSave, reloadTransactions])

  // ── Recurring Rules ───────────────────────────────────────────────────────────

  const addRecurringRule = useCallback(async (ruleData, { quiet = false } = {}) => {
    if (blocked()) return null
    const { data: row, error } = await insertRow('recurring_rules', {
      user_id: user.id,
      label: ruleData.label,
      amount: ruleData.amount,
      type: ruleData.type,
      frequency: ruleData.frequency,
      start_date: ruleData.startDate,
      end_date: ruleData.endDate || null,
      merchant: ruleData.merchant || null,
      notes: ruleData.notes || null,
      category_id: ruleData.categoryId || null,
      subcategory_id: ruleData.subcategoryId || null,
      is_paused: false,
    })

    if (error) {
      await failSave('save-recurring-rule', "Couldn't save the recurring rule", error,
        { quiet, reload: reloadRecurringRules })
      return null
    }
    const newRule = dbToRecurringRule(row)
    setRecurringRules(prev => [...prev, newRule])
    return newRule
  }, [user, failSave, reloadRecurringRules])

  // Saves a rule and applies it to its transactions. Confirmed rows are history and
  // only take the merchant name; pending rows are deleted and regenerated so they
  // follow the rule completely (see getRuleFieldsForRow).
  // Every step stops the save if it fails. Confirmed rows are written last, so a
  // failure anywhere leaves them unchanged. Returns null on failure, otherwise
  // { rule, pendingRows } with the regenerated rows, which have new ids.
  const updateRecurringRule = useCallback(async (id, updates, { quiet = false } = {}) => {
    if (blocked()) return null
    const fail = async (step, error, partial = true) => {
      console.error(`Updating the recurring rule stopped at: ${step}`)
      await failSave('save-recurring-rule', "Couldn't save the recurring rule", error,
        { quiet, partial, reload: reloadRulesAndTransactions })
      return null
    }

    const { data: row, error: ruleErr } = await supabase
      .from('recurring_rules')
      .update({
        label: updates.label,
        amount: updates.amount,
        type: updates.type,
        frequency: updates.frequency,
        start_date: updates.startDate,
        end_date: updates.endDate || null,
        merchant: updates.merchant || null,
        notes: updates.notes || null,
        category_id: updates.categoryId || null,
        subcategory_id: updates.subcategoryId || null,
      })
      .eq('id', id)
      .eq('user_id', user.id)
      .select()
      .single()
    if (ruleErr) return fail('saving the rule', ruleErr, false)

    const rule = dbToRecurringRule(row)
    setRecurringRules(prev => prev.map(r => r.id === id ? rule : r))

    // Delete ALL pending instances for this rule. Patching fields in-place is not
    // enough because schedule changes (start_date / frequency / end_date) would leave
    // instances with stale scheduled_dates, causing duplicates the next time
    // generateRecurringInstances runs. Deleting and regenerating is always correct.
    const { error: deleteErr } = await supabase.from('transactions')
      .delete()
      .eq('recurring_rule_id', id)
      .eq('is_pending', true)
      .eq('user_id', user.id)
    if (deleteErr) return fail('deleting pending instances', deleteErr)

    // Regenerate the viewed month from freshly read rows and the saved rule. The refs
    // can still hold the deleted rows here, which would make the generator skip their
    // dates. Other months regenerate when they are next opened.
    const fresh = await refreshTransactions()
    if (!fresh) return fail('reloading transactions', { message: 'see the query error above' })
    const otherRules = recurringRulesRef.current.filter(r => r.id !== id)
    const { rows: pendingRows, error: insertErr } =
      await generateRecurringInstances(currentMonthRef.current, fresh, [...otherRules, rule], id)
    if (insertErr) return fail('regenerating pending instances', insertErr)

    const confirmedFields = getRuleFieldsForRow(rule, false)
    if (Object.keys(confirmedFields).length > 0) {
      const { error: confirmedErr } = await supabase.from('transactions')
        .update(confirmedFields)
        .eq('recurring_rule_id', id)
        .not('is_pending', 'is', true) // also matches older rows where it is null
        .eq('user_id', user.id)
      if (confirmedErr) return fail('updating confirmed instances', confirmedErr)
      // The only confirmed field is the merchant, which has the same name in app state
      setTransactions(prev => prev.map(t =>
        t.recurringRuleId === id && !t.isPending ? { ...t, ...confirmedFields } : t
      ))
    }

    return { rule, pendingRows }
  }, [user, generateRecurringInstances, refreshTransactions, failSave, reloadRulesAndTransactions])

  const pauseRecurringRule = useCallback(async (id, isPaused) => {
    if (blocked()) return false
    const { error } = await updateRows(supabase
      .from('recurring_rules')
      .update({ is_paused: isPaused })
      .eq('id', id)
      .eq('user_id', user.id))
    if (error) {
      return failSave('pause-recurring-rule', `Couldn't ${isPaused ? 'pause' : 'resume'} the recurring rule`, error,
        { reload: reloadRecurringRules })
    }
    setRecurringRules(prev => prev.map(r => r.id === id ? { ...r, isPaused } : r))
    return true
  }, [user, failSave, reloadRecurringRules])

  const deleteRecurringRule = useCallback(async (id, { quiet = false } = {}) => {
    if (blocked()) return false
    const fail = (error, partial) =>
      failSave('delete-recurring-rule', "Couldn't delete the recurring rule", error,
        { quiet, partial, reload: reloadRulesAndTransactions })

    // Delete pending instances for this rule (confirmed instances stay, auto-detach via
    // ON DELETE SET NULL). If this fails the rule must stay, or its pending rows would
    // lose their link to it and never be cleaned up.
    const { error: pendingErr } = await supabase.from('transactions')
      .delete()
      .eq('recurring_rule_id', id)
      .eq('is_pending', true)
      .eq('user_id', user.id)
    if (pendingErr) return fail(pendingErr)

    const { error } = await supabase.from('recurring_rules').delete()
      .eq('id', id).eq('user_id', user.id)
    if (error) return fail(error, true)

    // Remove pending instances from local state; detach confirmed instances
    setTransactions(prev =>
      prev
        .filter(t => !(t.recurringRuleId === id && t.isPending))
        .map(t => t.recurringRuleId === id ? { ...t, recurringRuleId: null } : t)
    )
    setRecurringRules(prev => prev.filter(r => r.id !== id))
    return true
  }, [user, failSave, reloadRulesAndTransactions])

  // ── Paycheck Plans ────────────────────────────────────────────────────────────

  const addPaycheckPlan = useCallback(async ({ label, date, amount, monthKey }) => {
    if (blocked()) return null
    const { data: row, error } = await insertRow('paycheck_plans',
      { user_id: user.id, month_key: monthKey, date, amount, label })
    if (error) {
      await failSave('save-paycheck', "Couldn't save the paycheck", error, { reload: reloadPaycheckPlans })
      return null
    }
    const plan = dbToPaycheckPlan(row)
    setPaycheckPlans(prev => [...prev, plan])
    return plan
  }, [user, failSave, reloadPaycheckPlans])

  const updatePaycheckPlan = useCallback(async (id, { label, date, amount }) => {
    if (blocked()) return false
    const { data: row, error } = await supabase
      .from('paycheck_plans')
      .update({ label, date, amount })
      .eq('id', id)
      .eq('user_id', user.id)
      .select()
      .single()
    if (error) {
      return failSave('save-paycheck', "Couldn't save the paycheck", error, { reload: reloadPaycheckPlans })
    }
    const updated = dbToPaycheckPlan(row)
    setPaycheckPlans(prev => prev.map(p => p.id === id ? updated : p))
    return true
  }, [user, failSave, reloadPaycheckPlans])

  const deletePaycheckPlan = useCallback(async (id) => {
    if (blocked()) return false
    const { error } = await supabase
      .from('paycheck_plans')
      .delete()
      .eq('id', id)
      .eq('user_id', user.id)
    if (error) {
      return failSave('delete-paycheck', "Couldn't delete the paycheck", error, { reload: reloadPaycheckPlans })
    }
    setPaycheckPlans(prev => prev.filter(p => p.id !== id))
    return true
  }, [user, failSave, reloadPaycheckPlans])

  // ── Budgets ───────────────────────────────────────────────────────────────────
  // The screen shows `savedBudgets` with the unsaved edits on top (utils/budgetEdits),
  // so typing feels instant and a failed save falls back to what is really saved.
  // Every budget write goes through one queue: replies cannot arrive out of order, and
  // copying, resetting or clearing a month waits for the amounts typed before it.
  // Unsaved edits are also kept in localStorage until the database confirms them, so
  // closing the app in the middle of a save does not lose them (see loadAll).

  const setAmount = useCallback((target) => {
    if (blocked()) return Promise.resolve(false)
    const userId = user.id
    const key = editKey(target)
    const newEdit = makeEdit(savedBudgetsRef.current, budgetEditsRef.current.get(key), target)
    budgetEditsRef.current.set(key, newEdit)
    showBudgets(userId)

    return budgetQueueRef.current.save(key, newEdit, async (edit) => {
      const error = await writeBudgetAmount(userId, edit)
      // Clicking Sign out also ends the typing, so give that click time to arrive
      if (error) await new Promise(resolve => setTimeout(resolve, 1000))
      let stored = error ? undefined : edit.amount
      if (error && leavingRef.current) {
        // The page is closing, which cancels the request. Leave the edit stored for the
        // next load, and only report the failure if the page turns out to stay open.
        await new Promise(resolve => setTimeout(resolve, 2000))
        leavingRef.current = false
      }
      // With no reply the write may still have landed, so look before undoing it
      if (isNoReply(error)) stored = await readBudgetAmount(userId, edit)
      // Signed out before it was saved: leave the edit stored for this user's next sign-in
      if (error && sessionGuard.isSignedOut()) return false
      const ok = stored !== undefined && isSameAmount(stored, edit.amount)

      if (userIdRef.current !== userId) return ok
      if (stored !== undefined) savedBudgetsRef.current = withAmount(savedBudgetsRef.current, edit, stored)
      const isNewest = budgetEditsRef.current.get(key) === edit
      if (isNewest) budgetEditsRef.current.delete(key)
      showBudgets(userId)

      if (ok) return true
      // A newer amount is about to be saved, so only that one's result matters
      return failSave('save-budget-amount', "Couldn't save the budget amount", error, { quiet: !isNewest })
    })
  }, [user, showBudgets, failSave])

  // loadAll runs before setAmount is defined
  const setAmountRef = useRef(null)
  setAmountRef.current = setAmount

  const setBudgetAmount = useCallback((monthKey, categoryId, amount) =>
    setAmount({ monthKey, kind: 'category', id: categoryId, amount }), [setAmount])

  const setSubcategoryBudgetAmount = useCallback((monthKey, subcategoryId, amount) =>
    setAmount({ monthKey, kind: 'subcategory', id: subcategoryId, amount }), [setAmount])

  const getMonthBudget = useCallback((monthKey) => {
    return budgets[monthKey] ?? { planned: {}, subcategoryPlanned: {} }
  }, [budgets])

  const resetMonthBudget = useCallback(async (monthKey) => {
    if (blocked()) return false
    return budgetQueueRef.current.runAlone(async () => {
      const { error } = await supabase.from('budget_plans').delete()
        .eq('user_id', user.id).eq('month_key', monthKey)
      if (error) {
        return failSave('reset-budget', "Couldn't reset the budget", error, { reload: reloadBudgets })
      }
      setSavedMonth(user.id, monthKey, undefined)
      return true
    })
  }, [user, failSave, reloadBudgets, setSavedMonth])

  // public.copy_budget (supabase/copy_budget.sql) replaces the target month in one
  // transaction, so a failure leaves it exactly as it was.
  const copyBudget = useCallback(async (fromKey, toKey) => {
    if (blocked()) return false
    return budgetQueueRef.current.runAlone(async () => {
      // copy_budget works on whoever is signed in, which may have changed in the queue
      if (userIdRef.current !== user.id) return false
      const { data, error } = await supabase.rpc('copy_budget', { from_month: fromKey, to_month: toKey })
      if (error) {
        return failSave('copy-budget', "Couldn't copy the budget", error, { reload: reloadBudgets })
      }
      setSavedMonth(user.id, toKey, dbToBudgets(data)[toKey])
      return true
    })
  }, [user, failSave, reloadBudgets, setSavedMonth])

  // ── Categories ────────────────────────────────────────────────────────────────

  const addCategory = useCallback(async (category) => {
    if (blocked()) return false
    const sortOrder = categories.filter(c => c.type === category.type).length

    const { data: row, error } = await insertRow('categories', {
      user_id: user.id,
      name: category.name,
      type: category.type,
      color: category.color ?? '#6366f1',
      sort_order: sortOrder,
    })

    if (error) {
      return failSave('save-category', "Couldn't save the category", error, { reload: reloadCategories })
    }
    setCategories(prev => [...prev, { ...row, subcategories: [] }])
    return true
  }, [user, categories, failSave, reloadCategories])

  const updateCategory = useCallback(async (id, updates) => {
    if (blocked()) return false
    // Only these two are saved. The type of an existing category never changes.
    const fields = { name: updates.name, color: updates.color }
    const { error } = await updateRows(supabase
      .from('categories').update(fields)
      .eq('id', id).eq('user_id', user.id)) // defense-in-depth: RLS enforces this server-side too
    if (error) {
      return failSave('save-category', "Couldn't save the category", error, { reload: reloadCategories })
    }
    setCategories(prev => prev.map(c => c.id === id ? { ...c, ...fields } : c))
    return true
  }, [user, failSave, reloadCategories])

  // A category or subcategory delete also reaches budgets, transactions and rules
  const reloadAfterDelete = useCallback(async () => {
    const results = await Promise.all([reloadCategories(), reloadBudgets(), reloadRulesAndTransactions()])
    return results.every(Boolean)
  }, [reloadCategories, reloadBudgets, reloadRulesAndTransactions])

  // Deleting a category or subcategory also deletes its budget amounts in every month
  const dropBudgetAmounts = useCallback((categoryIds, subcategoryIds) => {
    const without = (amounts, ids) =>
      Object.fromEntries(Object.entries(amounts).filter(([id]) => !ids.includes(id)))
    savedBudgetsRef.current = Object.fromEntries(
      Object.entries(savedBudgetsRef.current).map(([monthKey, month]) => [monthKey, {
        planned: without(month.planned, categoryIds),
        subcategoryPlanned: without(month.subcategoryPlanned, subcategoryIds),
      }]))
    showBudgets(user.id)
  }, [user, showBudgets])

  const deleteCategory = useCallback(async (id) => {
    if (blocked()) return false
    // Subcategories and budget_plans cascade-delete from the DB schema. The database
    // refuses the delete while a transaction or a split uses the category. Categories.jsx
    // checks that first, but another tab or device may have added one since.
    const { error } = await supabase.from('categories').delete()
      .eq('id', id).eq('user_id', user.id) // defense-in-depth: RLS enforces this server-side too
    if (error) {
      const inUse = error.code === '23514' || error.code === '23503'
      return failSave('delete-category', "Couldn't delete the category", error, {
        text: inUse
          ? "Couldn't delete the category because transactions still use it. Move them to another category first."
          : undefined,
        reload: reloadAfterDelete,
      })
    }
    dropBudgetAmounts([id], categories.find(c => c.id === id)?.subcategories.map(s => s.id) ?? [])
    setCategories(prev => prev.filter(c => c.id !== id))
    setRecurringRules(prev => prev.map(r => r.categoryId === id ? { ...r, categoryId: null, subcategoryId: null } : r))
    return true
  }, [user, categories, failSave, reloadAfterDelete, dropBudgetAmounts])

  const addSubcategory = useCallback(async (categoryId, name) => {
    if (blocked()) return false
    const category = categories.find(c => c.id === categoryId)
    const sortOrder = category?.subcategories.length ?? 0

    const { data: row, error } = await insertRow('subcategories',
      { category_id: categoryId, user_id: user.id, name, sort_order: sortOrder })
    if (error) {
      return failSave('save-subcategory', "Couldn't save the subcategory", error, { reload: reloadCategories })
    }
    setCategories(prev => prev.map(c =>
      c.id === categoryId
        ? { ...c, subcategories: [...c.subcategories, { id: row.id, name: row.name }] }
        : c
    ))
    return true
  }, [user, categories, failSave, reloadCategories])

  const updateSubcategory = useCallback(async (categoryId, subId, name) => {
    if (blocked()) return false
    const { error } = await updateRows(supabase.from('subcategories').update({ name })
      .eq('id', subId).eq('user_id', user.id)) // defense-in-depth: RLS enforces this server-side too
    if (error) {
      return failSave('save-subcategory', "Couldn't save the subcategory", error, { reload: reloadCategories })
    }
    setCategories(prev => prev.map(c =>
      c.id === categoryId
        ? { ...c, subcategories: c.subcategories.map(s => s.id === subId ? { ...s, name } : s) }
        : c
    ))
    return true
  }, [user, failSave, reloadCategories])

  const deleteSubcategory = useCallback(async (categoryId, subId) => {
    if (blocked()) return false
    // budget_plans rows referencing this subcategory cascade-delete. Transactions, splits
    // and rules lose the subcategory (ON DELETE SET NULL), so local state must too: saving
    // one with the old id would be refused.
    const { error } = await supabase.from('subcategories').delete()
      .eq('id', subId).eq('user_id', user.id) // defense-in-depth: RLS enforces this server-side too
    if (error) {
      return failSave('delete-subcategory', "Couldn't delete the subcategory", error, { reload: reloadAfterDelete })
    }
    const clear = (item) => item.subcategoryId === subId ? { ...item, subcategoryId: null } : item
    dropBudgetAmounts([], [subId])
    setTransactions(prev => prev.map(t => t.splits ? { ...t, splits: t.splits.map(clear) } : clear(t)))
    setRecurringRules(prev => prev.map(clear))
    setCategories(prev => prev.map(c =>
      c.id === categoryId
        ? { ...c, subcategories: c.subcategories.filter(s => s.id !== subId) }
        : c
    ))
    return true
  }, [user, failSave, reloadAfterDelete, dropBudgetAmounts])

  // Moves show at once and are saved one after another. `key` is the list being ordered.
  // Each entry in orderEditsRef holds the newest unsaved order and `base`, the order that
  // is saved as far as we know, which comes back if the save and the reload both fail.
  const saveOrder = useCallback((key, table, categoryId, previousIds, ids) => {
    const move = { categoryId, ids, base: orderEditsRef.current.get(key)?.base ?? previousIds }
    orderEditsRef.current.set(key, move)
    setCategories(prev => applyOrder(prev, move))

    return orderQueueRef.current.save(key, move, async (saving) => {
      // Every position is written, so the order is complete even after a partial failure
      const results = await Promise.all(saving.ids.map((id, i) => updateRows(supabase
        .from(table).update({ sort_order: i })
        .eq('id', id).eq('user_id', user.id)))) // defense-in-depth
      const error = results.find(r => r.error)?.error
      const isNewest = () => orderEditsRef.current.get(key) === saving

      if (!error) {
        if (isNewest()) orderEditsRef.current.delete(key)
        else if (orderEditsRef.current.has(key)) orderEditsRef.current.get(key).base = saving.ids
        return true
      }
      // A newer move writes every position again, so only that one's result matters
      if (!isNewest()) return failSave('save-order', "Couldn't save the new order", error, { quiet: true })
      return failSave('save-order', "Couldn't save the new order", error, {
        partial: true,
        reload: async () => {
          if (isNewest()) orderEditsRef.current.delete(key)
          if (await reloadCategories()) return true
          if (!orderEditsRef.current.has(key)) {
            setCategories(prev => applyOrder(prev, { categoryId, ids: saving.base }))
          }
          return false
        },
      })
    })
  }, [user, failSave, reloadCategories])

  const moveCategory = useCallback(async (id, direction) => {
    if (blocked()) return false
    const type = categories.find(c => c.id === id)?.type
    const previousIds = categories.filter(c => c.type === type).map(c => c.id)
    const from = previousIds.indexOf(id)
    const to = direction === 'up' ? from - 1 : from + 1
    if (from === -1 || to < 0 || to >= previousIds.length) return false

    const ids = [...previousIds]
    ;[ids[from], ids[to]] = [ids[to], ids[from]]
    return saveOrder(`type:${type}`, 'categories', null, previousIds, ids)
  }, [categories, saveOrder])

  const moveSubcategory = useCallback(async (categoryId, fromSubId, toSubId) => {
    if (blocked()) return false
    const previousIds = categories.find(c => c.id === categoryId)?.subcategories.map(s => s.id) ?? []
    const from = previousIds.indexOf(fromSubId)
    const to = previousIds.indexOf(toSubId)
    if (from === -1 || to === -1) return false

    const ids = [...previousIds]
    ids.splice(to, 0, ...ids.splice(from, 1))
    return saveOrder(`category:${categoryId}`, 'subcategories', categoryId, previousIds, ids)
  }, [categories, saveOrder])

  // ── Clear month data ──────────────────────────────────────────────────────────

  const clearMonthData = useCallback(async (monthKey) => {
    if (blocked()) return
    // Deletes all transactions and budget plans for a single month.
    // transaction_splits cascade-delete from the DB schema.
    // `date` is a date column, so filter by range (LIKE is not valid on it).
    // Returns { error, reloaded }. If a step fails, the data is reloaded so the screen
    // shows what is left; `reloaded` is false when that failed too.
    const [y, m] = monthKey.split('-').map(Number)
    const monthStart = `${monthKey}-01`
    const nextMonthStart = m === 12
      ? `${y + 1}-01-01`
      : `${y}-${String(m + 1).padStart(2, '0')}-01`

    const fail = async (step, error) => {
      console.error(`Failed to clear month ${step}:`, error)
      const results = await Promise.all([
        refreshTransactions({ fresh: true }), reloadBudgets(), reloadPaycheckPlans(),
      ])
      return { error, reloaded: results.every(Boolean) }
    }

    return budgetQueueRef.current.runAlone(async () => {
      const { error: txErr } = await supabase.from('transactions').delete()
        .eq('user_id', user.id)
        .gte('date', monthStart)
        .lt('date', nextMonthStart)
      if (txErr) return fail('transactions', txErr)

      const { error: planErr } = await supabase.from('budget_plans').delete()
        .eq('user_id', user.id)
        .eq('month_key', monthKey)
      if (planErr) return fail('budget plans', planErr)

      const { error: paycheckErr } = await supabase.from('paycheck_plans').delete()
        .eq('user_id', user.id)
        .eq('month_key', monthKey)
      if (paycheckErr) return fail('paycheck plans', paycheckErr)

      setTransactions(prev => prev.filter(t => !t.date?.startsWith(monthKey)))
      setSavedMonth(user.id, monthKey, undefined)
      setPaycheckPlans(prev => prev.filter(p => p.monthKey !== monthKey))
      return { error: null }
    })
  }, [user, refreshTransactions, reloadBudgets, reloadPaycheckPlans, setSavedMonth])

  // ── Import all data (for Settings restore) ────────────────────────────────────

  // ── Read backup (version 2, raw database rows) ───────────────────────────────
  // Reads every backup table straight from the database rather than from app
  // state, so pending flags, rule links, rules and paycheck plans are all kept.
  // Returns { error, backup } and downloads nothing: Settings reads ahead of
  // time so the download itself can run synchronously inside the click.
  // Not a mutation: the read-only demo account may export.

  const readBackup = useCallback(async () => {
    if (!user) return { error: 'Not signed in.', backup: null }
    const results = await Promise.all(TABLES.map(table => fetchAll(() => backupQuery(table, user.id))))
    const failed = results.find(r => r.error)
    if (failed) {
      console.error('readBackup: read failed:', failed.error)
      return { error: failed.error.message || 'Could not read your data.', backup: null }
    }
    const rows = Object.fromEntries(TABLES.map((table, i) => [table, results[i].data]))
    return { error: null, backup: buildBackupV2(rows) }
  }, [user])

  // ── Import all data (for Settings restore) ────────────────────────────────────
  // The whole restore runs in public.restore_backup (supabase/restore_backup.sql),
  // one transaction, so a failure leaves the account exactly as it was.
  // The caller must already have downloaded a safety copy (see Settings: the
  // copy is read before Confirm is enabled and downloaded first thing in the
  // click). Returns { error: null } just before reloading, or { error, changed }
  // where changed is false (nothing was written), true (the restore ran but the
  // counts differ), or 'unknown' (the server never replied).

  const importAllData = useCallback(async (file) => {
    if (blocked()) return
    // Rules already in the account survive a restore whose file has none
    // (version 1), so pending items may keep links to them.
    const existingRuleIds = recurringRulesRef.current.map(r => r.id)
    const check = validateBackup(file, { existingRuleIds })
    if (!check.ok) return { error: check.errors.join(' '), changed: false }

    let payload
    let sent
    try {
      const v2 = check.version === 1 ? convertV1ToV2(file, { existingRuleIds }).backup : file
      payload = remapIds(v2)
      sent = validateBackup(payload, { existingRuleIds })
    } catch (err) {
      return { error: err.message, changed: false }
    }
    if (!sent.ok) return { error: sent.errors.join(' '), changed: false }

    const { data: got, error } = await supabase.rpc('restore_backup', { payload })
    if (error) {
      console.error('restore_backup failed:', error)
      // A database or API error carries a code and means the transaction rolled
      // back. No code means the request failed in transit and the reply is lost.
      return error.code
        ? { error: 'The database could not restore this backup.', changed: false }
        : { error: 'The restore did not finish.', changed: 'unknown' }
    }

    const mismatches = TABLES.filter(t => (got?.[t] ?? null) !== sent.counts[t])
    if (mismatches.length > 0) {
      const detail = mismatches
        .map(t => `${t}: sent ${sent.counts[t] ?? 'none'}, restored ${got?.[t] ?? 'none'}`)
        .join('; ')
      return { error: `Row counts do not match (${detail}).`, changed: true }
    }

    window.location.reload()
    return { error: null }
  }, [user])

  // ── Derived ───────────────────────────────────────────────────────────────────

  const currentMonthTransactions = useMemo(
    () => transactions.filter(t => t.date?.startsWith(currentMonth)),
    [transactions, currentMonth]
  )

  const currentMonthBudget = useMemo(
    () => budgets[currentMonth] ?? { planned: {}, subcategoryPlanned: {} },
    [budgets, currentMonth]
  )

  const currentMonthPaycheckPlans = useMemo(
    () => paycheckPlans.filter(p => p.monthKey === currentMonth),
    [paycheckPlans, currentMonth]
  )

  const value = useMemo(() => ({
    currentMonth,
    setCurrentMonth,
    categories,
    transactions,
    currentMonthTransactions,
    budgets,
    currentMonthBudget,
    loading,
    readOnly,
    theme,
    setTheme,
    isDark,
    recurringRules,
    paycheckPlans,
    currentMonthPaycheckPlans,
    addPaycheckPlan,
    updatePaycheckPlan,
    deletePaycheckPlan,
    refreshTransactions,
    addTransaction,
    updateTransaction,
    deleteTransaction,
    confirmTransaction,
    setTransactionsPending,
    addRecurringRule,
    updateRecurringRule,
    pauseRecurringRule,
    deleteRecurringRule,
    generateRecurringInstances,
    setBudgetAmount,
    getMonthBudget,
    addCategory,
    updateCategory,
    deleteCategory,
    addSubcategory,
    updateSubcategory,
    deleteSubcategory,
    moveCategory,
    resetMonthBudget,
    setSubcategoryBudgetAmount,
    copyBudget,
    moveSubcategory,
    readBackup,
    importAllData,
    clearMonthData,
  }), [
    currentMonth, setCurrentMonth,
    categories, transactions, currentMonthTransactions,
    budgets, currentMonthBudget, loading, readOnly,
    theme, setTheme, isDark,
    recurringRules, paycheckPlans, currentMonthPaycheckPlans,
    addPaycheckPlan, updatePaycheckPlan, deletePaycheckPlan,
    refreshTransactions,
    addTransaction, updateTransaction, deleteTransaction, confirmTransaction, setTransactionsPending,
    addRecurringRule, updateRecurringRule, pauseRecurringRule, deleteRecurringRule, generateRecurringInstances,
    setBudgetAmount, getMonthBudget,
    resetMonthBudget, setSubcategoryBudgetAmount, copyBudget, moveSubcategory,
    addCategory, updateCategory, deleteCategory,
    addSubcategory, updateSubcategory, deleteSubcategory,
    moveCategory, readBackup, importAllData, clearMonthData,
  ])

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>
}

export function useApp() {
  const ctx = useContext(AppContext)
  if (!ctx) throw new Error('useApp must be used inside AppProvider')
  return ctx
}
