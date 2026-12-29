import { createContext, useContext, useState, useEffect } from 'react'
import { supabase, sessionGuard, AUTH_STORAGE_KEY } from '../lib/supabase'

const AuthContext = createContext(null)

// supabase-js retries a failed refresh for up to 30 seconds before getSession() answers
const SESSION_CHECK_TIMEOUT = 5000

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null)
  // Start as true so the app doesn't flash the login page on load
  const [loading, setLoading] = useState(true)
  const [needsPasswordSetup, setNeedsPasswordSetup] = useState(false)
  // This device holds a session, but Supabase can't be reached to refresh it
  const [cantConnect, setCantConnect] = useState(false)

  useEffect(() => {
    // Read the hash BEFORE calling getSession() — supabase-js doesn't clear it
    // automatically, but we want to capture it before any navigation removes it.
    const isInviteLink = window.location.hash.includes('type=invite')

    const timer = setTimeout(() => setCantConnect(sessionGuard.hasSession()), SESSION_CHECK_TIMEOUT)

    supabase.auth.getSession().then(({ data: { session } }) => {
      clearTimeout(timer)
      setCantConnect(!session && sessionGuard.hasSession())
      setUser(session?.user ?? null)
      if (session && isInviteLink) {
        setNeedsPasswordSetup(true)
        // Strip the token hash from the URL so a hard refresh doesn't re-trigger this
        window.history.replaceState(null, '', window.location.pathname + window.location.search)
      }
      setLoading(false)
    })

    // Keep user state in sync with Supabase auth events (sign in, sign out, token refresh)
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
      // A late token refresh of a session that was signed out on this device
      if (session && sessionGuard.isEnded(session)) return
      if (session || event === 'SIGNED_OUT') setCantConnect(false)
      setUser(session?.user ?? null)
    })

    // Another tab signed out without help from supabase-js, so there was no auth event
    const onStorage = (e) => {
      if (e.key === AUTH_STORAGE_KEY && e.newValue === null) {
        setCantConnect(false)
        setUser(null)
      }
    }
    window.addEventListener('storage', onStorage)

    return () => {
      clearTimeout(timer)
      subscription.unsubscribe()
      window.removeEventListener('storage', onStorage)
    }
  }, [])

  const isDemoMode = !!(user && import.meta.env.VITE_DEMO_USER_ID && user.id === import.meta.env.VITE_DEMO_USER_ID)

  const signIn = (email, password) =>
    supabase.auth.signInWithPassword({ email, password })

  // The demo-login Edge Function creates a one-time token for the demo account, so
  // no demo credential ships in the app.
  const signInAsDemo = async () => {
    // A second demo sign-in landing between the two calls replaces the token, so
    // one failed exchange is worth a retry with a new one.
    for (let attempt = 1; ; attempt++) {
      const { data, error } = await supabase.functions.invoke('demo-login', { method: 'POST' })
      if (error) return { error }
      if (!data?.token_hash) return { error: new Error(data?.error ?? 'demo-login returned no token') }

      const { error: verifyError } = await supabase.auth.verifyOtp({
        token_hash: data.token_hash,
        type: 'email',
      })
      if (!verifyError) return { error: null }
      console.warn(`Demo sign-in attempt ${attempt} failed: ${verifyError.message}`)
      if (attempt === 2) return { error: verifyError }
    }
  }

  // signUp is intentionally absent — account creation is invite-only.
  // New users are created exclusively via the admin invite flow in Settings.

  // Always local. All the Batch Apps share one Supabase user, and every visitor
  // shares the demo account, so the default scope would end the session in every
  // app on every device. The guard also clears this device when that fails.
  const signOut = async () => {
    await sessionGuard.signOut(supabase.auth)
    setUser(null)
  }

  const updateEmail = (newEmail) =>
    supabase.auth.updateUser({ email: newEmail })

  const updatePassword = (newPassword) =>
    supabase.auth.updateUser({ password: newPassword })

  const clearNeedsPasswordSetup = () => setNeedsPasswordSetup(false)

  return (
    <AuthContext.Provider value={{
      user, loading, cantConnect, isDemoMode,
      needsPasswordSetup, clearNeedsPasswordSetup,
      signIn, signInAsDemo, signOut, updateEmail, updatePassword,
    }}>
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth() {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider')
  return ctx
}
