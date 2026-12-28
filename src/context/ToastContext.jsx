import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { AlertCircle, X } from 'lucide-react'
import { useAuth } from './AuthContext'

const ToastContext = createContext(null)

const VISIBLE_MS = 10000
const MAX_LINES = 3

// The one error message for failed saves, shown on every page and above open dialogs.
// Each action has one line, so repeating a failed action never stacks messages.
export function ToastProvider({ children }) {
  const { user } = useAuth()
  const [lines, setLines] = useState([]) // [{ action, text, id }], oldest first
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const nextId = useRef(0)

  // action identifies what failed, such as 'save-transaction'; text is what the user reads
  const showError = useCallback((action, text) => {
    const line = { action, text, id: ++nextId.current }
    setLines(prev => [...prev.filter(l => l.action !== action), line].slice(-MAX_LINES))
  }, [])

  const dismiss = useCallback(() => {
    setLines([])
    setHovered(false)
    setFocused(false)
  }, [])

  // A message about one account must not stay on screen for the next one
  useEffect(() => { dismiss() }, [user?.id, dismiss])

  // Every new line restarts the timer, and it never runs while the box is in use
  const paused = hovered || focused
  useEffect(() => {
    if (lines.length === 0 || paused) return
    const t = setTimeout(dismiss, VISIBLE_MS)
    return () => clearTimeout(t)
  }, [lines, paused, dismiss])

  const value = useMemo(() => ({ showError }), [showError])

  return (
    <ToastContext.Provider value={value}>
      {children}
      {/* The live region stays mounted so screen readers announce what is added to it.
          It sits at the top because the undo toast, the add button and the forms'
          Save buttons are at the bottom. */}
      <div
        className="fixed top-3 left-4 right-4 sm:left-1/2 sm:right-auto sm:-translate-x-1/2 sm:w-full sm:max-w-md z-[70] pointer-events-none"
        style={{ marginTop: 'env(safe-area-inset-top)' }}
      >
        <div
          className={lines.length === 0 ? '' : 'pointer-events-auto flex items-start gap-2.5 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100 text-sm pl-4 pr-2 py-2 rounded-xl shadow-xl border border-red-300 dark:border-red-700'}
          onPointerEnter={e => { if (e.pointerType === 'mouse') setHovered(true) }}
          onPointerLeave={() => setHovered(false)}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
        >
          {lines.length > 0 && <AlertCircle size={16} className="text-red-500 dark:text-red-400 flex-shrink-0 mt-1.5" />}
          <div role="alert" aria-atomic="false" data-save-errors className="flex-1 min-w-0">
            {lines.map(line => (
              <p key={line.id} className="py-1 break-words">{line.text}</p>
            ))}
          </div>
          {lines.length > 0 && (
            <button
              type="button"
              onClick={dismiss}
              aria-label="Dismiss message"
              className="p-2 rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors flex-shrink-0"
            >
              <X size={15} />
            </button>
          )}
        </div>
      </div>
    </ToastContext.Provider>
  )
}

export function useErrorToast() {
  const ctx = useContext(ToastContext)
  if (!ctx) throw new Error('useErrorToast must be used inside ToastProvider')
  return ctx
}
