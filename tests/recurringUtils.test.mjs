// Standalone test for src/utils/recurringUtils.js. Run with: node --test tests/recurringUtils.test.mjs
// Lives outside src/ so it is never part of the Vite bundle.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  getMissingOccurrences, getRuleFieldsForRow, getScheduledDateForRule, mergeRuleEdit,
} from '../src/utils/recurringUtils.js'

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

// ── getScheduledDateForRule ─────────────────────────────────────────────────

test('a payment takes the rule occurrence nearest to it in the same month', () => {
  assert.equal(getScheduledDateForRule(rule(), '2026-12-03'), '2026-12-01')
  assert.equal(getScheduledDateForRule(rule({ startDate: '2026-12-08' }), '2026-12-03'), '2026-12-08')
  const weekly = rule({ frequency: 'weekly', startDate: '2026-12-02' })
  assert.equal(getScheduledDateForRule(weekly, '2026-12-12'), '2026-12-09')
  assert.equal(getScheduledDateForRule(weekly, '2026-12-13'), '2026-12-16')
})

test('a tie takes the earlier occurrence, also across a clock change', () => {
  const biweekly = (startDate) => rule({ frequency: 'biweekly', startDate })
  assert.equal(getScheduledDateForRule(biweekly('2026-12-01'), '2026-12-08'), '2026-12-01')
  assert.equal(getScheduledDateForRule(biweekly('2026-03-01'), '2026-03-08'), '2026-03-01')
  assert.equal(getScheduledDateForRule(biweekly('2026-10-25'), '2026-11-15'), '2026-11-08')
})

test('a payment keeps its own date when the rule has no occurrence that month', () => {
  assert.equal(getScheduledDateForRule(rule({ startDate: '2027-01-01' }), '2026-12-28'), '2026-12-28')
  assert.equal(getScheduledDateForRule(rule({ frequency: 'yearly', startDate: '2026-03-01' }), '2026-12-03'), '2026-12-03')
  assert.equal(getScheduledDateForRule(rule({ startDate: '2026-01-10', endDate: '2026-12-05' }), '2026-12-03'), '2026-12-03')
})

test('a rule on the 31st uses the last day of a shorter month', () => {
  assert.equal(getScheduledDateForRule(rule({ startDate: '2026-01-31' }), '2026-02-26'), '2026-02-28')
})

// ── getMissingOccurrences ───────────────────────────────────────────────────

const missing = (rules, txns, month = '2026-12') =>
  getMissingOccurrences(rules, txns, month).map(m => `${m.rule.id} ${m.date}`)
const linked = (over = {}) => txn({ scheduledDate: '2026-12-01', ...over })
const unlinked = (over = {}) => linked({ recurringRuleId: null, ...over })

test('a linked transaction fills its scheduled date, whatever its own date is', () => {
  assert.deepEqual(missing([rule()], [linked({ date: '2026-12-03' })]), [])
  assert.deepEqual(missing([rule()], [linked({ scheduledDate: null })]), ['rule-rent 2026-12-01'])
  assert.deepEqual(missing([rule()], [linked()], '2027-01'), ['rule-rent 2027-01-01'])
})

test('an unlinked payment with the same details and scheduled date fills the date', () => {
  assert.deepEqual(missing([rule()], [unlinked()]), [])
})

test('an unlinked payment that differs, or has no scheduled date, does not fill it', () => {
  for (const over of [
    { scheduledDate: null }, { scheduledDate: '2026-12-02' }, { type: 'income' }, { merchant: 'Other' },
    { categoryId: 'cat-food' }, { subcategoryId: null }, { splits: [{ categoryId: 'cat-home', amount: 1 }] },
  ]) assert.deepEqual(missing([rule()], [unlinked(over)]), ['rule-rent 2026-12-01'], JSON.stringify(over))
})

test('empty, null and missing details count as the same', () => {
  for (const a of ['', null, undefined]) for (const b of ['', null, undefined]) {
    const r = rule({ merchant: a, categoryId: a, subcategoryId: a })
    assert.deepEqual(missing([r], [unlinked({ merchant: b, categoryId: b, subcategoryId: b })]), [])
  }
})

test('one unlinked payment stands in for only one rule', () => {
  const twins = [rule({ id: 'a' }), rule({ id: 'b' })]
  assert.deepEqual(missing(twins, [unlinked()]), ['b 2026-12-01'])
  assert.deepEqual(missing(twins, [unlinked(), unlinked({ id: 'txn-2' })]), [])
  assert.deepEqual(missing(twins, [linked({ id: 'txn-2', recurringRuleId: 'a' }), unlinked()]), [])
})

test('a rule without a category takes it from the transaction form', () => {
  const rule = { label: 'Gym', frequency: 'monthly', startDate: '2026-01-01', endDate: null, amount: 5, merchant: null, notes: null, type: 'expense', categoryId: null, subcategoryId: null }
  const original = { amount: 5, merchant: null, notes: null, type: 'expense', categoryId: 'food', subcategoryId: 'snacks' }
  const updates = mergeRuleEdit(rule, original, { ...rule, categoryId: 'food', subcategoryId: 'snacks' })
  assert.equal(updates.categoryId, 'food')
  assert.equal(updates.subcategoryId, 'snacks')
})
