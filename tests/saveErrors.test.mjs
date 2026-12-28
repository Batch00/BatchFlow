// Run with: node --test tests/saveErrors.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isNoReply, saveErrorText } from '../src/utils/saveErrors.js'
import { FRESH_READ_HEADER, fetchWithFreshReads } from '../src/utils/freshRead.js'

test('only a missing reply is blamed on the connection', () => {
  const noReply = { message: 'TypeError: Failed to fetch', details: '', hint: '', code: '' }
  const refused = { message: 'violates check', details: null, hint: null, code: '23514' }
  const gateway = { message: '<html>502</html>' }
  assert.deepEqual([noReply, refused, gateway, null].map(isNoReply), [true, false, false, false])
  assert.equal(saveErrorText("Couldn't save it", noReply), "Couldn't save it. Check your connection and try again.")
  assert.equal(saveErrorText("Couldn't save it", refused), "Couldn't save it. Please try again.")
})

test('only marked reads skip the offline copy, and the marker is not sent', async (t) => {
  const calls = []
  t.mock.method(globalThis, 'fetch', async (input, init) => { calls.push(init) })
  const normal = { headers: { apikey: 'k' } }
  await fetchWithFreshReads('https://x', normal)
  await fetchWithFreshReads('https://x', { headers: new Headers({ apikey: 'k', [FRESH_READ_HEADER]: '1' }) })
  assert.equal(calls[0], normal)
  assert.equal(calls[1].cache, 'no-store')
  assert.equal(calls[1].headers.get('apikey'), 'k')
  assert.equal(calls[1].headers.has(FRESH_READ_HEADER), false)
})
