// Confirms the database refuses writes from the demo account. It signs in through
// the deployed demo-login function, the same way the app does. Run with:
//   node --env-file=.env scripts/check-demo-readonly.mjs
import { randomUUID } from 'node:crypto'
import { createClient } from '@supabase/supabase-js'

const DEMO_USER_ID = 'c079f26a-b70b-4eb7-a04a-e0c17769facc'
const REFUSAL = 'The BatchFlow demo account is read-only.'
// demo-login only answers the app's own origins
const ORIGIN = 'https://batchflow.batch-apps.com'

const url = process.env.VITE_SUPABASE_URL
const anonKey = process.env.VITE_SUPABASE_ANON_KEY
if (!url || !anonKey) {
  console.error('Missing VITE_SUPABASE_URL or VITE_SUPABASE_ANON_KEY')
  process.exit(1)
}

const demo = createClient(url, anonKey, {
  auth: { autoRefreshToken: false, persistSession: false },
})

async function main() {
  const { data, error: loginError } = await demo.functions.invoke('demo-login', {
    headers: { Origin: ORIGIN },
  })
  if (loginError) throw loginError
  if (!data?.token_hash) throw new Error(data?.error ?? 'demo-login returned no token')

  const { data: session, error: verifyError } = await demo.auth.verifyOtp({
    token_hash: data.token_hash,
    type: 'email',
  })
  if (verifyError) throw verifyError

  try {
    if (session.user?.id !== DEMO_USER_ID) throw new Error('Not the demo user')
    await checkInsert()
  } finally {
    // Local only, so other visitors' demo sessions keep working
    await demo.auth.signOut({ scope: 'local' })
  }
}

async function checkInsert() {
  const id = randomUUID()
  const { error } = await demo.from('categories').insert({
    id,
    user_id: DEMO_USER_ID,
    name: 'Demo write check',
    type: 'expense',
    color: '#6366f1',
    sort_order: 999,
  })

  // Row level security also refuses with 42501, so the message has to match too
  if (error?.code === '42501' && error.message === REFUSAL) {
    console.log(`PASS: insert refused with 42501 (${error.message})`)
    return
  }

  process.exitCode = 1
  if (error) {
    console.error(`FAIL: insert failed for another reason: ${error.code} ${error.message}`)
    return
  }

  console.error(`FAIL: the demo user was able to insert category ${id}`)
  // A delete that matches no row is not an error, so ask for the deleted row back
  const { data: deleted, error: deleteError } = await demo
    .from('categories').delete().eq('id', id).select('id')
  if (deleted?.length === 1) console.error(`Test row ${id} deleted`)
  else console.error(`Could not delete test row ${id}: ${deleteError?.message ?? 'no row was deleted'}`)
}

main().catch((err) => {
  console.error('FAIL: could not run the check:', err)
  process.exitCode = 1
})
