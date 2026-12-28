// Marks a read that must come from the database and never from the service worker's
// offline copy. Only reloads after a failed save use it: there an old copy would be
// shown as if it were what is saved. The service worker leaves `no-store` requests
// alone (see runtimeCaching in vite.config.js), so they fail when offline.
export const FRESH_READ_HEADER = 'x-batchflow-fresh-read'

// fetch for the Supabase client. The marker header is removed before sending.
export function fetchWithFreshReads(input, init) {
  const headers = new Headers(init?.headers)
  if (!headers.has(FRESH_READ_HEADER)) return fetch(input, init)
  headers.delete(FRESH_READ_HEADER)
  return fetch(input, { ...init, headers, cache: 'no-store' })
}
