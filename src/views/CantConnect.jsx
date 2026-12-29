import { useEffect } from 'react'
import { LogoMark } from '../components/common/Logo'

const RETRY_MS = 5000

export default function CantConnect() {
  useEffect(() => {
    const timer = setTimeout(() => window.location.reload(), RETRY_MS)
    return () => clearTimeout(timer)
  }, [])

  return (
    <div className="min-h-screen bg-slate-100 dark:bg-slate-900 flex flex-col items-center justify-center p-4 text-center">
      <LogoMark size={48} />
      <h1 className="mt-4 text-xl font-bold text-slate-900 dark:text-slate-100">Can't connect</h1>
      <p className="mt-2 max-w-xs text-sm text-slate-500 dark:text-slate-400">
        You are still signed in. This page tries again every few seconds.
      </p>
      <button
        onClick={() => window.location.reload()}
        className="mt-6 px-4 py-2 text-sm font-medium rounded-lg bg-indigo-600 text-white hover:bg-indigo-700 transition-colors"
      >
        Try again
      </button>
    </div>
  )
}
