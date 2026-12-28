// Budget amounts that are typed but not confirmed by the database yet.
// The screen shows the saved budgets with these edits on top, so dropping a failed
// edit brings back the saved amount and never touches a newer one.
//
// An edit is { monthKey, kind: 'category'|'subcategory', id, amount, known }.
// `known` lists the amounts the database may hold while the edit is unsaved: the
// saved one (null for none) and any older edit that was already on its way.

const FIELD = { category: 'planned', subcategory: 'subcategoryPlanned' }

export const isSameAmount = (a, b) =>
  a === null || b === null ? a === b : Math.abs(a - b) < 0.005

export const editKey = ({ monthKey, kind, id }) => `${monthKey}:${kind}:${id}`

export function getAmount(budgets, { monthKey, kind, id }) {
  return budgets[monthKey]?.[FIELD[kind]]?.[id] ?? null
}

// Returns budgets with one amount replaced, or removed when amount is null
export function withAmount(budgets, target, amount) {
  const month = budgets[target.monthKey] ?? { planned: {}, subcategoryPlanned: {} }
  const field = FIELD[target.kind]
  const amounts = { ...month[field] }
  if (amount === null) delete amounts[target.id]
  else amounts[target.id] = amount
  return { ...budgets, [target.monthKey]: { ...month, [field]: amounts } }
}

export function applyEdits(budgets, edits) {
  return edits.reduce((result, edit) => withAmount(result, edit, edit.amount), budgets)
}

// Builds an edit. `previous` is the unsaved edit it replaces, if there is one.
export function makeEdit(saved, previous, target) {
  const known = previous ? [...previous.known, previous.amount] : [getAmount(saved, target)]
  return { ...target, known }
}

// Picks the stored edits that still need saving after the app was closed. An edit is
// dropped when its amount is already saved, when the amount was changed somewhere
// else since, or when its category or subcategory is gone.
export function getUnfinishedEdits(edits, saved, categories) {
  if (!Array.isArray(edits)) return []
  const ids = {
    category: new Set(categories.map(c => c.id)),
    subcategory: new Set(categories.flatMap(c => c.subcategories.map(s => s.id))),
  }
  return edits.filter(edit => {
    if (!ids[edit?.kind]?.has(edit.id) || !Array.isArray(edit.known)) return false
    const current = getAmount(saved, edit)
    return !isSameAmount(current, edit.amount) && edit.known.some(k => isSameAmount(current, k))
  })
}
