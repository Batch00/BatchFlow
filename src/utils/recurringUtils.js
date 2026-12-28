// ── Recurring transaction utilities ──────────────────────────────────────────

export const FREQUENCY_LABELS = {
  weekly: 'Weekly',
  biweekly: 'Biweekly',
  monthly: 'Monthly',
  yearly: 'Yearly',
}

// Pad date parts to YYYY-MM-DD string (using local time to avoid DST shift)
function toDateStr(d) {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

// Parse YYYY-MM-DD at noon local time to avoid DST edge cases
function parseDate(str) {
  const [y, m, d] = str.split('-').map(Number)
  return new Date(y, m - 1, d, 12, 0, 0)
}

/**
 * Returns all dates (YYYY-MM-DD strings) when a recurring rule fires within
 * the given monthKey (YYYY-MM).
 *
 * rule must have: { frequency, startDate, endDate (nullable) }
 */
export function getOccurrencesInMonth(rule, monthKey) {
  const [year, month] = monthKey.split('-').map(Number)
  const monthStart = new Date(year, month - 1, 1, 12, 0, 0)
  const monthEnd   = new Date(year, month, 0, 12, 0, 0) // last day of month

  const ruleStart = parseDate(rule.startDate)
  if (ruleStart > monthEnd) return [] // rule hasn't started yet

  const ruleEnd = rule.endDate ? parseDate(rule.endDate) : null
  if (ruleEnd && ruleEnd < monthStart) return [] // rule already ended

  const results = []

  if (rule.frequency === 'monthly') {
    const targetDay = ruleStart.getDate()
    const daysInMonth = new Date(year, month, 0).getDate()
    const actualDay = Math.min(targetDay, daysInMonth)
    const occurrence = new Date(year, month - 1, actualDay, 12, 0, 0)
    if (occurrence >= ruleStart && (!ruleEnd || occurrence <= ruleEnd)) {
      results.push(toDateStr(occurrence))
    }
  } else if (rule.frequency === 'yearly') {
    const targetMonth = ruleStart.getMonth() // 0-indexed
    if (targetMonth === month - 1) {
      const targetDay = ruleStart.getDate()
      const daysInMonth = new Date(year, month, 0).getDate()
      const actualDay = Math.min(targetDay, daysInMonth)
      const occurrence = new Date(year, month - 1, actualDay, 12, 0, 0)
      if (occurrence >= ruleStart && (!ruleEnd || occurrence <= ruleEnd)) {
        results.push(toDateStr(occurrence))
      }
    }
  } else {
    // weekly (7 days) or biweekly (14 days) — iterate from rule start.
    // Step by calendar days (re-anchored to noon each time) rather than a fixed
    // millisecond delta, so DST transitions don't drift the time-of-day and
    // cause the last-day-of-month boundary comparison to miss an occurrence.
    const stepDays = rule.frequency === 'weekly' ? 7 : 14
    const advance = (d) =>
      new Date(d.getFullYear(), d.getMonth(), d.getDate() + stepDays, 12, 0, 0)
    let current = new Date(ruleStart)
    // Advance to first occurrence >= monthStart
    while (current < monthStart) {
      current = advance(current)
    }
    while (current <= monthEnd) {
      if (!ruleEnd || current <= ruleEnd) {
        results.push(toDateStr(current))
      }
      current = advance(current)
    }
  }

  return results
}

/**
 * Returns the scheduled date for a transaction that is being linked to a rule: the
 * rule occurrence nearest to the transaction date in the same month, or the
 * transaction date if the rule has none that month. A tie goes to the earlier one.
 */
export function getScheduledDateForRule(rule, date) {
  const distance = (d) => Math.abs(Number(d.slice(8)) - Number(date.slice(8)))
  return getOccurrencesInMonth(rule, date.slice(0, 7)).reduce(
    (best, d) => (best === null || distance(d) < distance(best) ? d : best),
    null
  ) ?? date
}

// Turning recurring off unlinks a payment from its rule but keeps its scheduled date.
// It still counts as the payment for that date while its details match the rule.
function isUnlinkedPaymentFor(t, rule, date) {
  const same = (a, b) => (a || null) === (b || null)
  return !t.recurringRuleId && !t.splits && t.scheduledDate === date && t.type === rule.type &&
    same(t.merchant, rule.merchant) &&
    same(t.categoryId, rule.categoryId) &&
    same(t.subcategoryId, rule.subcategoryId)
}

/**
 * Lists the { rule, date } occurrences in a month that have no transaction yet.
 * One unlinked payment can stand in for only one rule on its date, and rules earlier
 * in the list are matched first.
 */
export function getMissingOccurrences(rules, transactions, monthKey) {
  const usedIds = new Set()
  const missing = []
  for (const rule of rules) {
    for (const date of getOccurrencesInMonth(rule, monthKey)) {
      if (transactions.some(t => t.recurringRuleId === rule.id && t.scheduledDate === date)) continue
      const standIn = transactions.find(t => !usedIds.has(t.id) && isUnlinkedPaymentFor(t, rule, date))
      if (standIn) usedIds.add(standIn.id)
      else missing.push({ rule, date })
    }
  }
  return missing
}

/**
 * Returns the next occurrence date string (YYYY-MM-DD) on or after today,
 * or null if the rule has ended or will never fire again.
 * Searches up to 24 months ahead.
 */
export function getNextOccurrence(rule) {
  const today = new Date()
  today.setHours(12, 0, 0, 0)
  const todayStr = toDateStr(today)

  const searchDate = new Date(today.getFullYear(), today.getMonth(), 1, 12, 0, 0)
  for (let i = 0; i < 24; i++) {
    const y = searchDate.getFullYear()
    const m = searchDate.getMonth() + 1
    const monthKey = `${y}-${String(m).padStart(2, '0')}`
    const occurrences = getOccurrencesInMonth(rule, monthKey)
    for (const d of occurrences) {
      if (d >= todayStr) return d
    }
    searchDate.setMonth(searchDate.getMonth() + 1)
  }
  return null
}

/**
 * Decides which transaction columns a recurring rule writes to a linked row.
 * Pending rows follow the rule completely. Confirmed rows are history: they only
 * take the merchant name, and a rule with no merchant leaves them alone.
 */
export function getRuleFieldsForRow(rule, isPending) {
  if (!isPending) return rule.merchant ? { merchant: rule.merchant } : {}
  return {
    amount: rule.amount,
    type: rule.type,
    merchant: rule.merchant || null,
    notes: rule.notes || null,
    category_id: rule.categoryId || null,
    subcategory_id: rule.subcategoryId || null,
  }
}

/**
 * Builds the rule update for a save made from the transaction modal.
 * A confirmed transaction can hold older values than its rule, so a field only
 * reaches the rule when it was changed in the form. A note on a confirmed
 * transaction belongs to that transaction and never reaches the rule. Type, category
 * and subcategory move together so they can never be mixed from two sources. A rule
 * whose category was deleted takes them from the form, because it creates no payments
 * until it has a category again.
 *
 * rule: the rule when the form opened. original: the transaction being edited.
 * edited: the rule fields read from the form.
 * Returns the full set of rule fields, or null when the rule does not change.
 */
export function mergeRuleEdit(rule, original, edited) {
  const same = (a, b) => (a || null) === (b || null)
  const changed = (...keys) => keys.some(k => !same(edited[k], original[k]))
  const categorySource = changed('categoryId', 'subcategoryId') || !rule.categoryId ? edited : rule

  const updates = {
    label: edited.label,
    frequency: edited.frequency,
    startDate: edited.startDate,
    endDate: edited.endDate,
    amount: changed('amount') ? edited.amount : rule.amount,
    merchant: changed('merchant') ? edited.merchant : rule.merchant,
    notes: original.isPending && changed('notes') ? edited.notes : rule.notes,
    type: categorySource.type,
    categoryId: categorySource.categoryId,
    subcategoryId: categorySource.subcategoryId,
  }
  return Object.keys(updates).some(k => !same(updates[k], rule[k])) ? updates : null
}
