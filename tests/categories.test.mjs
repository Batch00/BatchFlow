// Run with: node --test tests/categories.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { reorder } from '../src/utils/reorder.js'
import {
  getBudgetMonths, getCategoryBlock, getCategoryDeleteText, getSubcategoryDeleteText,
} from '../src/utils/categoryUsage.js'

// ── reorder ──────────────────────────────────────────────────────────────────

test('reorder keeps unlisted items in place and ignores unknown ids', () => {
  const items = ['a', 'x', 'b', 'c'].map(id => ({ id }))
  assert.deepEqual(reorder(items, ['c', 'gone', 'a', 'b']).map(i => i.id), ['c', 'x', 'a', 'b'])
})

// ── categoryUsage ────────────────────────────────────────────────────────────

const home = { id: 'home', name: 'Home', subcategories: [{ id: 'rent', name: 'Rent' }] }

test('a category in use is blocked, counting splits and naming rules', () => {
  const transactions = [
    { categoryId: 'home', isPending: true },
    { categoryId: null, splits: [{ categoryId: 'home' }, { categoryId: 'home' }] },
    { categoryId: 'food' },
  ]
  const rules = [{ categoryId: 'home', label: 'Rent' }, { categoryId: 'home', label: 'Gym' }]
  const text = getCategoryBlock(home, transactions, rules)
  assert.match(text, /2 transactions \(1 pending\) use it/)
  assert.match(text, /rules "Rent" and "Gym" use it/)
  assert.equal(getCategoryBlock(home, [{ categoryId: 'food' }], []), null)
})

test('delete texts count the months whose budget amounts go too', () => {
  const budgets = {
    '2026-10': { planned: { home: 5 }, subcategoryPlanned: { rent: 5 } },
    '2026-11': { planned: {}, subcategoryPlanned: { rent: 5 } },
    '2026-12': { planned: { home: 0 }, subcategoryPlanned: {} },
  }
  assert.deepEqual(getBudgetMonths(budgets, 'home', ['rent']), ['2026-10', '2026-11'])
  assert.match(getCategoryDeleteText(home, budgets, '2026-12'), /1 subcategory will be deleted too[\s\S]*2 months will be deleted too, including past months/)
  assert.match(getCategoryDeleteText(home, { '2026-12': budgets['2026-10'] }, '2026-12'), /1 month will be deleted too\./)
  assert.doesNotMatch(getCategoryDeleteText(home, {}, '2026-12'), /budget/)
  assert.match(
    getSubcategoryDeleteText(home.subcategories[0], [{ subcategoryId: 'rent' }], [{ subcategoryId: 'rent' }], budgets, '2026-12'),
    /1 transaction and 1 recurring rule will stay in the category/)
})
