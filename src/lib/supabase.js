import { createClient } from '@supabase/supabase-js'
import { fetchWithFreshReads } from '../utils/freshRead'
import { createSessionGuard } from '../utils/sessionGuard'

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY

if (!supabaseUrl || !supabaseAnonKey) {
  throw new Error(
    'Missing Supabase environment variables. ' +
    'Ensure VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY are set in your .env file.'
  )
}

// localStorage, or memory when the browser blocks it (the same fallback as supabase-js)
function getDeviceStorage() {
  try {
    localStorage.setItem('batchflow:storageTest', '1')
    localStorage.removeItem('batchflow:storageTest')
    return localStorage
  } catch {
    const items = new Map()
    return {
      getItem: (key) => items.get(key) ?? null,
      setItem: (key, value) => { items.set(key, value) },
      removeItem: (key) => { items.delete(key) },
    }
  }
}

// The default key of supabase-js. Changing it would sign everyone out.
export const AUTH_STORAGE_KEY = `sb-${new URL(supabaseUrl).hostname.split('.')[0]}-auth-token`

export const sessionGuard = createSessionGuard({
  storage: getDeviceStorage(),
  storageKey: AUTH_STORAGE_KEY,
  fetch: fetchWithFreshReads,
})

export const supabase = createClient(supabaseUrl, supabaseAnonKey, {
  auth: { storage: sessionGuard.storage, storageKey: AUTH_STORAGE_KEY },
  global: { fetch: sessionGuard.fetch },
})
