import { createContext, useContext, useState, useEffect } from 'react'
import { supabase } from '../lib/supabase'

const AuthContext = createContext(null)

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null)
  // Start as true so the app doesn't flash the login page on load
  const [loading, setLoading] = useState(true)
  const [needsPasswordSetup, setNeedsPasswordSetup] = useState(false)

  useEffect(() => {
    // Read the hash BEFORE calling getSession() — supabase-js doesn't clear it
    // automatically, but we want to capture it before any navigation removes it.
    const isInviteLink = window.location.hash.includes('type=invite')

    supabase.auth.getSession().then(({ data: { session } }) => {
      setUser(session?.user ?? null)
      if (session && isInviteLink) {
        setNeedsPasswordSetup(true)
        // Strip the token hash from the URL so a hard refresh doesn't re-trigger this
        window.history.replaceState(null, '', window.location.pathname + window.location.search)
      }
      setLoading(false)
    })

    // Keep user state in sync with Supabase auth events (sign in, sign out, token refresh)
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      setUser(session?.user ?? null)
    })

    return () => subscription.unsubscribe()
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

  // Every visitor shares the demo account, and the default scope would end all of
  // their sessions.
  const signOut = () => supabase.auth.signOut(isDemoMode ? { scope: 'local' } : undefined)

  const updateEmail = (newEmail) =>
    supabase.auth.updateUser({ email: newEmail })

  const updatePassword = (newPassword) =>
    supabase.auth.updateUser({ password: newPassword })

  const clearNeedsPasswordSetup = () => setNeedsPasswordSetup(false)

  return (
    <AuthContext.Provider value={{
      user, loading, isDemoMode,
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
