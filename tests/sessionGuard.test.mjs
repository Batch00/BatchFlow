// Run with: node --test tests/sessionGuard.test.mjs
// Uses the real supabase-js client against a fake server.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createClient } from '@supabase/supabase-js'
import { createSessionGuard, getSessionId } from '../src/utils/sessionGuard.js'

const KEY = 'sb-demo-auth-token'
const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms))
const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

function makeSession(name, { expired = false, refreshToken = `${name}-1` } = {}) {
  const expires_at = Math.floor(Date.now() / 1000) + (expired ? -60 : 3600)
  return {
    access_token: `${encode({ alg: 'HS256' })}.${encode({ sub: name, session_id: `session-${name}`, exp: expires_at })}.c2ln`,
    refresh_token: refreshToken, token_type: 'bearer', expires_in: 3600, expires_at,
    user: { id: name, email: `${name}@example.test` },
  }
}

// `server` answers sign-out and refresh requests. Password sign-ins always work.
function setup(session, server) {
  const items = new Map([[KEY, JSON.stringify(session)], ['batchflow:theme', '"light"'], ['batchflow:unsavedBudget:a', '[1]']])
  const storage = {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => { items.set(key, value) },
    removeItem: (key) => { items.delete(key) },
  }
  const calls = []
  const guard = createSessionGuard({
    storage, storageKey: KEY, timeout: 60,
    fetch: async (url, init) => {
      const call = String(url).split('/auth/v1/')[1]
      calls.push(call)
      if (call === 'token?grant_type=password') return json(makeSession(JSON.parse(init.body).email.split('@')[0]))
      return server(call, init)
    },
  })
  const events = []
  const client = createClient('https://demo.supabase.co', 'anon', {
    auth: { storage: guard.storage, storageKey: KEY, autoRefreshToken: false },
    global: { fetch: guard.fetch },
  })
  client.auth.onAuthStateChange((event, s) => { events.push([event, s?.user?.id ?? null]) })
  const storedUser = () => JSON.parse(items.get(KEY) ?? 'null')?.user.id ?? null
  const signIn = (name) => client.auth.signInWithPassword({ email: `${name}@example.test`, password: 'x' })
  return { guard, client, items, calls, events, storedUser, signIn }
}

const never = () => new Promise(() => {})
const offline = async () => { throw new TypeError('Failed to fetch') }

test('a normal sign-out ends only this session on the server and keeps other settings', async () => {
  const app = setup(makeSession('a'), async () => new Response(null, { status: 204 }))
  await app.guard.signOut(app.client.auth)
  assert.deepEqual(app.calls, ['logout?scope=local'])
  assert.equal(app.storedUser(), null)
  assert.equal(app.items.get('batchflow:theme'), '"light"')
  assert.equal(app.items.get('batchflow:unsavedBudget:a'), '[1]')
  assert.ok(app.events.some(([event]) => event === 'SIGNED_OUT'))
})

const failures = {
  'offline': offline,
  'a 500 error': async () => json({ msg: 'x' }, 500),
  'a 503 error': async () => json({ msg: 'x' }, 503),
  'no reply': never,
}
for (const [name, server] of Object.entries(failures)) {
  for (const expired of [false, true]) {
    test(`signs out on this device with ${name}${expired ? ' and an expired token' : ''}`, async () => {
      const app = setup(makeSession('a', { expired }), server)
      const startedAt = Date.now()
      await app.guard.signOut(app.client.auth)
      assert.ok(Date.now() - startedAt < 500)
      assert.equal(app.storedUser(), null)
      assert.equal(app.guard.isSignedOut(), true)
      assert.equal(app.items.get('batchflow:theme'), '"light"')
      assert.equal(app.items.get('batchflow:unsavedBudget:a'), '[1]')
      assert.equal((await app.client.auth.getSession()).data.session, null)
    })
  }
}

test('a late sign-out reply does not sign out the next person', async () => {
  let reply
  const app = setup(makeSession('a'), () => new Promise(resolve => { reply = resolve }))
  await app.guard.signOut(app.client.auth)
  await app.signIn('b')
  reply(new Response(null, { status: 204 }))
  await wait(20)
  assert.equal(app.storedUser(), 'b')
  assert.deepEqual(app.events.at(-1), ['SIGNED_IN', 'b'])
})

test('a late token refresh does not sign the device back in', async () => {
  let reply
  const app = setup(makeSession('a', { expired: true }), () => new Promise(resolve => { reply = resolve }))
  await wait(10) // the refresh is on its way before the click
  await app.guard.signOut(app.client.auth)
  reply(json(makeSession('a', { refreshToken: 'a-2' })))
  await wait(20)
  assert.equal(app.storedUser(), null)
  assert.ok(!app.events.some(([event]) => event === 'TOKEN_REFRESHED'))
})

test('a refresh that is still being retried leaves the next person signed in', async () => {
  const app = setup(makeSession('a', { expired: true }), offline)
  await app.guard.signOut(app.client.auth)
  await app.signIn('b')
  const sent = app.calls.length
  await wait(900) // supabase-js tries again after 200, 400 and 800 ms
  assert.equal(app.storedUser(), 'b')
  assert.equal(app.calls.length, sent) // the old token is never sent again
  app.items.delete(KEY) // lets the retries stop, so the test can end
})

for (const status of [429, 500]) {
  test(`a ${status} during a token refresh keeps the session, and the retry works`, async () => {
    let failing = true
    const app = setup(makeSession('a', { expired: true }), async () =>
      failing ? json({ msg: 'x' }, status) : json(makeSession('a', { refreshToken: 'a-2' })))
    await wait(100)
    assert.ok(app.calls.length >= 1)
    assert.equal(app.storedUser(), 'a')
    assert.equal(app.guard.hasSession(), true)
    failing = false
    assert.equal((await app.client.auth.getSession()).data.session.refresh_token, 'a-2')
    assert.ok(!app.events.some(([event]) => event === 'SIGNED_OUT'))
  })
}

test('a refused refresh still signs out', async () => {
  const app = setup(makeSession('a', { expired: true }), async () =>
    json({ error_code: 'refresh_token_not_found', msg: 'x' }, 400))
  assert.equal((await app.client.auth.getSession()).data.session, null)
  assert.equal(app.storedUser(), null)
  assert.equal(app.guard.hasSession(), false)
})

test('another tab cannot store an ended session, but a new sign-in works', async () => {
  const app = setup(makeSession('a'), offline)
  await app.guard.signOut(app.client.auth)
  const refreshed = makeSession('a', { refreshToken: 'a-2' })
  const otherTab = createSessionGuard({ // shares the storage, not the memory
    storage: { getItem: k => app.items.get(k) ?? null, setItem: (k, v) => app.items.set(k, v), removeItem: k => app.items.delete(k) },
    storageKey: KEY, fetch: offline,
  })
  assert.equal(otherTab.isEnded(refreshed), true)
  otherTab.storage.setItem(KEY, JSON.stringify(refreshed))
  assert.equal(app.storedUser(), null)
  app.items.set(KEY, JSON.stringify(refreshed)) // written by an older version of the app
  assert.equal(otherTab.storage.getItem(KEY), null)
  await app.signIn('b')
  assert.equal(app.storedUser(), 'b')
  assert.equal(app.guard.isSignedOut(), false)
})

test('the stored list has session ids only and stays short', async () => {
  const app = setup(makeSession('a'), offline)
  for (let i = 0; i < 12; i++) {
    app.items.set(KEY, JSON.stringify(makeSession(`user${i}`)))
    await app.guard.signOut(app.client.auth)
  }
  const ids = JSON.parse(app.items.get('batchflow:endedSessions'))
  assert.equal(ids.length, 10)
  assert.equal(ids.at(-1), 'session-user11')
  assert.equal(getSessionId({ access_token: 'broken' }), null)
})

test('the storage key is the supabase-js default, so nobody is signed out by the update', () => {
  const plain = createClient('https://demo.supabase.co', 'anon', { auth: { autoRefreshToken: false } })
  assert.equal(plain.auth.storageKey, KEY)
})
