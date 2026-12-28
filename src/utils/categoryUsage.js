import { hasSplits } from './budgetUtils.js'

// What a category or subcategory delete would touch, and the text that says so.
// The database refuses to delete a category that a transaction uses: a transaction or
// a split must have a category. Deleting one that only a recurring rule uses would
// work, but the rule could not create payments any more, so the app refuses that too.

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`

const quoteList = (names) => {
  const quoted = names.map(n => `"${n}"`)
  return quoted.length < 2
    ? quoted.join('')
    : `${quoted.slice(0, -1).join(', ')} and ${quoted[quoted.length - 1]}`
}

// field: 'categoryId' or 'subcategoryId'
export function getTransactionsUsing(transactions, field, id) {
  return transactions.filter(t =>
    hasSplits(t) ? t.splits.some(s => s?.[field] === id) : t[field] === id)
}

// Months with a planned amount above zero for the category or any of its subcategories
export function getBudgetMonths(budgets, categoryId, subcategoryIds) {
  return Object.keys(budgets).filter(monthKey =>
    budgets[monthKey].planned?.[categoryId] > 0 ||
    subcategoryIds.some(id => budgets[monthKey].subcategoryPlanned?.[id] > 0))
}

function budgetWarning(months, thisMonth) {
  if (months.length === 0) return ''
  const past = months.some(m => m < thisMonth) ? ', including past months' : ''
  return `Its budget amounts in ${plural(months.length, 'month')} will be deleted too${past}.`
}

// Returns why a category can't be deleted, or null when it can
export function getCategoryBlock(category, transactions, rules) {
  const used = getTransactionsUsing(transactions, 'categoryId', category.id)
  const pending = used.filter(t => t.isPending).length
  const usedBy = rules.filter(r => r.categoryId === category.id).map(r => r.label)
  const reasons = []
  if (used.length > 0) {
    reasons.push(
      `${plural(used.length, 'transaction')}${pending > 0 ? ` (${pending} pending)` : ''} ` +
      `${used.length === 1 ? 'uses' : 'use'} it. Move ${used.length === 1 ? 'it' : 'them'} to another category first.`)
  }
  if (usedBy.length > 0) {
    reasons.push(
      `The recurring ${usedBy.length === 1 ? 'rule' : 'rules'} ${quoteList(usedBy)} ` +
      `${usedBy.length === 1 ? 'uses' : 'use'} it. Choose another category on the Recurring page first.`)
  }
  return reasons.length > 0 ? [`"${category.name}" can't be deleted.`, ...reasons].join('\n\n') : null
}

export function getCategoryDeleteText(category, budgets, thisMonth) {
  const subs = category.subcategories
  return [
    `Delete "${category.name}"?`,
    subs.length > 0 && `Its ${subs.length === 1 ? '1 subcategory' : `${subs.length} subcategories`} will be deleted too.`,
    budgetWarning(getBudgetMonths(budgets, category.id, subs.map(s => s.id)), thisMonth),
    "This can't be undone.",
  ].filter(Boolean).join('\n\n')
}

export function getSubcategoryDeleteText(sub, transactions, rules, budgets, thisMonth) {
  const used = getTransactionsUsing(transactions, 'subcategoryId', sub.id).length
  const ruleCount = rules.filter(r => r.subcategoryId === sub.id).length
  const users = [
    used > 0 && plural(used, 'transaction'),
    ruleCount > 0 && plural(ruleCount, 'recurring rule'),
  ].filter(Boolean)
  return [
    `Delete subcategory "${sub.name}"?`,
    users.length > 0 && `${users.join(' and ')} will stay in the category but no longer have a subcategory.`,
    budgetWarning(getBudgetMonths(budgets, null, [sub.id]), thisMonth),
    "This can't be undone.",
  ].filter(Boolean).join('\n\n')
}
