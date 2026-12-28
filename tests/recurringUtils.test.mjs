// Standalone test for src/utils/recurringUtils.js. Run with: node --test tests/recurringUtils.test.mjs
// Lives outside src/ so it is never part of the Vite bundle.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { getRuleFieldsForRow, mergeRuleEdit } from '../src/utils/recurringUtils.js'

// ── Fixtures ────────────────────────────────────────────────────────────────

// The rule was raised to 1600 after the transaction was confirmed at 1500.
const rule = (over = {}) => ({
  id: 'rule-rent', label: 'Rent', frequency: 'monthly', startDate: '2026-01-01', endDate: null,
  amount: 1600, type: 'expense', merchant: 'Landlord', notes: 'rule note',
  categoryId: 'cat-home', subcategoryId: 'sub-rent', isPaused: false, ...over,
})
const txn = (over = {}) => ({
  id: 'txn-nov', date: '2026-11-01', amount: 1500, type: 'expense', merchant: 'Landlord', notes: 'old note',
  categoryId: 'cat-home', subcategoryId: 'sub-rent', recurringRuleId: 'rule-rent', isPending: false, ...over,
})
// What the modal reads from the form when nothing has been touched
const form = (over = {}) => ({
  label: 'Rent', frequency: 'monthly', startDate: '2026-01-01', endDate: null,
  amount: 1500, type: 'expense', merchant: 'Landlord', notes: 'old note',
  categoryId: 'cat-home', subcategoryId: 'sub-rent', ...over,
})

// ── getRuleFieldsForRow ─────────────────────────────────────────────────────

test('a confirmed row takes only the merchant', () => {
  assert.deepEqual(getRuleFieldsForRow(rule(), false), { merchant: 'Landlord' })
})

test('a confirmed row takes nothing from a rule with no merchant', () => {
  assert.deepEqual(getRuleFieldsForRow(rule({ merchant: '' }), false), {})
  assert.deepEqual(getRuleFieldsForRow(rule({ merchant: null }), false), {})
})

test('a pending row takes every field, as database columns', () => {
  assert.deepEqual(getRuleFieldsForRow(rule(), true), {
    amount: 1600, type: 'expense', merchant: 'Landlord', notes: 'rule note',
    category_id: 'cat-home', subcategory_id: 'sub-rent',
  })
})

test('a pending row gets null for the rule fields that are blank', () => {
  const fields = getRuleFieldsForRow(rule({ merchant: '', notes: '', subcategoryId: null }), true)
  assert.equal(fields.merchant, null)
  assert.equal(fields.notes, null)
  assert.equal(fields.subcategory_id, null)
})

// ── mergeRuleEdit ───────────────────────────────────────────────────────────

test('an untouched form does not change the rule, even when the values differ', () => {
  assert.equal(mergeRuleEdit(rule(), txn(), form()), null)
})

test('blank strings and null count as the same value', () => {
  const r = rule({ merchant: '', notes: '' })
  assert.equal(mergeRuleEdit(r, txn({ merchant: '', notes: '' }), form({ merchant: null, notes: null })), null)
})

test('a note on a confirmed transaction never reaches the rule', () => {
  assert.equal(mergeRuleEdit(rule(), txn(), form({ notes: 'paid late' })), null)
  assert.equal(mergeRuleEdit(rule(), txn(), form({ notes: 'paid late', amount: 1700 })).notes, 'rule note')
})

test('a note on a pending transaction reaches the rule without dragging its amount along', () => {
  const updates = mergeRuleEdit(rule(), txn({ isPending: true }), form({ notes: 'new note' }))
  assert.equal(updates.notes, 'new note')
  assert.equal(updates.amount, 1600)
})

test('a changed amount reaches the rule without dragging the old note along', () => {
  const updates = mergeRuleEdit(rule(), txn(), form({ amount: 1700 }))
  assert.equal(updates.amount, 1700)
  assert.equal(updates.notes, 'rule note')
})

test('schedule and label come from the form', () => {
  const updates = mergeRuleEdit(rule(), txn(), form({ label: 'Flat', frequency: 'weekly', startDate: '2026-01-05', endDate: '2027-01-01' }))
  assert.equal(updates.label, 'Flat')
  assert.equal(updates.frequency, 'weekly')
  assert.equal(updates.startDate, '2026-01-05')
  assert.equal(updates.endDate, '2027-01-01')
  assert.equal(updates.amount, 1600)
})

test('changing only the subcategory moves type, category and subcategory together', () => {
  const r = rule({ type: 'income', categoryId: 'cat-income', subcategoryId: 'sub-pay' })
  const updates = mergeRuleEdit(r, txn(), form({ subcategoryId: 'sub-insurance' }))
  assert.equal(updates.type, 'expense')
  assert.equal(updates.categoryId, 'cat-home')
  assert.equal(updates.subcategoryId, 'sub-insurance')
})
