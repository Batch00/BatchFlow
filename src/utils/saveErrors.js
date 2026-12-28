// Plain wording for failed saves. Raw database errors go to the console only.

// Used when an update ran without an error but changed nothing, which means the row
// is no longer there (deleted in another tab, for example).
export const NO_ROW_ERROR = { code: 'NO_ROW', message: 'The update matched no row.' }

// True when the request never got a reply, so the write may or may not have landed.
// supabase-js reports that as an error with `details` and an empty code. An answer
// from the database always has a code, and one from a gateway has no `details`.
export function isNoReply(error) {
  return typeof error === 'object' && error !== null && !error.code && 'details' in error
}

// problem is a full clause such as "Couldn't save the transaction"
export function saveErrorText(problem, error) {
  return isNoReply(error)
    ? `${problem}. Check your connection and try again.`
    : `${problem}. Please try again.`
}
