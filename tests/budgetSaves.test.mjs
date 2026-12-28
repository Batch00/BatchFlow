// Run with: node --test tests/budgetSaves.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createSaveQueue } from '../src/utils/saveQueue.js'
import { applyEdits, getUnfinishedEdits, makeEdit, withAmount } from '../src/utils/budgetEdits.js'

const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms))

// ── saveQueue ────────────────────────────────────────────────────────────────

test('saves of one key never overlap and end on the newest value', async () => {
  const queue = createSaveQueue()
  const sent = []
  const write = async (value) => { sent.push(value); await wait(value === 1 ? 30 : 1); return value }
  const first = queue.save('a', 1, write)
  await wait(5) // 1 is on its way
  const second = queue.save('a', 2, write)
  const third = queue.save('a', 3, write)
  assert.deepEqual(await Promise.all([first, second, third]), [1, 3, 3])
  assert.deepEqual(sent, [1, 3])
})

test('a task that runs alone waits for earlier saves and goes before later ones', async () => {
  const queue = createSaveQueue()
  const order = []
  const write = async (value) => { await wait(5); order.push(value) }
  queue.save('a', 'before', write)
  queue.runAlone(async () => { await wait(5); order.push('alone') })
  await queue.save('a', 'after', write)
  assert.deepEqual(order, ['before', 'alone', 'after'])
})

test('a save that throws does not block the next one', async () => {
  const queue = createSaveQueue()
  await assert.rejects(queue.save('a', 1, async () => { throw new Error('x') }))
  assert.equal(await queue.save('a', 2, async v => v), 2)
})

// ── budgetEdits ──────────────────────────────────────────────────────────────

const food = { monthKey: '2026-12', kind: 'category', id: 'food' }
const categories = [{ id: 'food', subcategories: [{ id: 'snacks' }] }]

test('edits show on top of the saved budgets without changing them', () => {
  const saved = withAmount({}, food, 100)
  const shown = applyEdits(saved, [{ ...food, amount: 250 }])
  assert.equal(shown['2026-12'].planned.food, 250)
  assert.equal(saved['2026-12'].planned.food, 100)
  assert.deepEqual(withAmount(saved, food, null)['2026-12'].planned, {})
})

test('an unfinished edit is saved again only when nothing else changed the amount', () => {
  const saved = withAmount({}, food, 100)
  const first = makeEdit(saved, undefined, { ...food, amount: 200 })
  const second = makeEdit(saved, first, { ...food, amount: 300 })
  assert.deepEqual(second.known, [100, 200])
  const unfinished = (amount) => getUnfinishedEdits([second], withAmount({}, food, amount), categories).length
  assert.equal(unfinished(100), 1) // nothing arrived
  assert.equal(unfinished(200), 1) // only the older edit arrived
  assert.equal(unfinished(300), 0) // it did arrive
  assert.equal(unfinished(50), 0)  // changed on another device
  assert.equal(getUnfinishedEdits([second], saved, []).length, 0) // category deleted
  assert.equal(getUnfinishedEdits('broken', saved, categories).length, 0)
})

test('an unfinished edit of an amount that had no row is saved again', () => {
  const edit = makeEdit({}, undefined, { ...food, kind: 'subcategory', id: 'snacks', amount: 5 })
  assert.deepEqual(edit.known, [null])
  assert.equal(getUnfinishedEdits([edit], {}, categories).length, 1)
})
