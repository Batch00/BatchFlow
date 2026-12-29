// Makes signing out always work on this device, even offline or when Supabase fails.
//
// supabase-js keeps the session when its sign-out request fails, and it can hold its
// lock for 30 seconds while it retries a token refresh. The guard gives the normal
// sign-out a few seconds, then clears the stored session itself. After that:
// - the ended session can never be stored again, so a late refresh in this tab or
//   another one cannot sign the device back in;
// - requests still waiting for the ended session are cut off, so they cannot remove
//   the session of whoever signs in next.
//
// It also keeps the session when a token refresh fails with a temporary server error.

const ENDED_KEY = 'batchflow:endedSessions' // ids only, never tokens
const ENDED_LIMIT = 10
export const SIGN_OUT_TIMEOUT = 3000

const parse = (text) => {
  try { return JSON.parse(text) } catch { return null }
}

// The session id inside the access token. It survives refreshes, and every sign-in
// gets a new one.
export function getSessionId(session) {
  try {
    const payload = session.access_token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')
    return JSON.parse(atob(payload)).session_id ?? null
  } catch {
    return null
  }
}

export function createSessionGuard({ storage, storageKey, fetch, timeout = SIGN_OUT_TIMEOUT }) {
  const endedIds = new Set()     // also stored, for other tabs and the next load
  const endedTokens = new Set()  // refresh tokens of ended sessions, this tab only
  const waiting = new Set()      // cuts off an auth request that is on its way
  let signingOut = null

  const readSession = () => parse(storage.getItem(storageKey))
  const readEndedIds = () => {
    const ids = parse(storage.getItem(ENDED_KEY))
    return Array.isArray(ids) ? ids : []
  }

  const isEnded = (session) => {
    const id = getSessionId(session)
    return id !== null && (endedIds.has(id) || readEndedIds().includes(id))
  }

  const sessionGone = () => new Response(
    JSON.stringify({ error_code: 'signed_out', msg: 'Signed out on this device' }),
    { status: 401, headers: { 'Content-Type': 'application/json' } })

  function endSession(started) {
    const id = getSessionId(started)
    if (id) {
      endedIds.add(id)
      try {
        const ids = [...readEndedIds().filter(other => other !== id), id].slice(-ENDED_LIMIT)
        storage.setItem(ENDED_KEY, JSON.stringify(ids))
      } catch (e) {
        console.error('Failed to store the ended session:', e)
      }
    }
    const stored = readSession() // a refresh may have replaced the token since
    for (const session of [started, stored]) {
      if (session?.refresh_token && getSessionId(session) === id) endedTokens.add(session.refresh_token)
    }
    // Never remove a session that another tab started in the meantime
    if (!stored || getSessionId(stored) === id) {
      for (const suffix of ['', '-code-verifier', '-user']) storage.removeItem(storageKey + suffix)
    }
    for (const cut of [...waiting]) cut()
  }

  async function runSignOut(auth) {
    const started = readSession()
    let timer
    const timedOut = new Promise(resolve => {
      timer = setTimeout(() => resolve({ error: new Error('Timed out') }), timeout)
    })
    const { error } = await Promise.race([
      auth.signOut({ scope: 'local' }).catch(err => ({ error: err })),
      timedOut,
    ])
    clearTimeout(timer)
    if (error) console.warn('Signed out on this device only:', error.message)
    if (started) endSession(started)
  }

  return {
    isEnded,

    // True while signing out and once no session is stored
    isSignedOut: () => signingOut !== null || !readSession(),

    // True while this device holds a session, even one that can't be refreshed right now
    hasSession() {
      const session = readSession()
      return session !== null && !isEnded(session)
    },

    // Always ends with no session on this device. Never rejects.
    signOut(auth) {
      signingOut ??= runSignOut(auth).finally(() => { signingOut = null })
      return signingOut
    },

    // Storage for the Supabase client that refuses an ended session
    storage: {
      getItem(key) {
        const value = storage.getItem(key)
        return key === storageKey && value && isEnded(parse(value)) ? null : value
      },
      setItem(key, value) {
        if (key === storageKey && isEnded(parse(value))) return
        storage.setItem(key, value)
      },
      removeItem: (key) => storage.removeItem(key),
    },

    // fetch for the Supabase client. Only sign-out and refresh requests are treated
    // differently.
    async fetch(input, init) {
      const url = String(input?.url ?? input)
      const isLogout = url.includes('/auth/v1/logout')
      const isRefresh = url.includes('/auth/v1/token?grant_type=refresh_token')
      if (!isLogout && !isRefresh) return fetch(input, init)

      const isLate = isLogout ? !signingOut : endedTokens.has(parse(init?.body)?.refresh_token)
      if (isLate) {
        // supabase-js removes the stored session after a refusal, but not after a
        // network error, so someone who has signed in since stays signed in
        if (readSession()) throw new TypeError('This session has ended')
        return sessionGone()
      }

      // The real request goes on, so a slow sign-out can still reach the server
      let cut
      const cutOff = new Promise(resolve => { cut = () => resolve(sessionGone()) })
      waiting.add(cut)
      try {
        const response = await Promise.race([fetch(input, init), cutOff])
        // supabase-js deletes the session when a refresh fails with a 500 or a rate
        // limit. Both are temporary, so report them as 503, which it retries.
        if (isRefresh && (response.status === 429 || response.status >= 500)) {
          return new Response(null, { status: 503 })
        }
        return response
      } finally {
        waiting.delete(cut)
      }
    },
  }
}
