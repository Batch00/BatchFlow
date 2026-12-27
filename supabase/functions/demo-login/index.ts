import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

// Server only. Never move this email into a file the browser loads.
const DEMO_EMAIL = 'demo@batch-apps.com'
// Must match demo_user_id() in supabase/demo_data.sql.
const DEMO_USER_ID = 'c079f26a-b70b-4eb7-a04a-e0c17769facc'

const ALLOWED_ORIGINS = ['https://batchflow.batch-apps.com', 'http://localhost:5173']

function respond(body: unknown, origin: string | null, status = 200): Response {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'Vary': 'Origin',
  }
  if (origin) {
    headers['Access-Control-Allow-Origin'] = origin
    headers['Access-Control-Allow-Methods'] = 'POST, OPTIONS'
    headers['Access-Control-Allow-Headers'] = 'authorization, x-client-info, apikey, content-type'
  }
  return new Response(JSON.stringify(body), { status, headers })
}

// Gives a signed-out visitor a one-time token for the read-only demo account, so
// no demo credential ships in the app. The request body is never read, and only
// the hashed token is returned: never the action link, the email OTP or the user.
Deno.serve(async (req: Request): Promise<Response> => {
  // 1. Only the app itself may ask for a demo session
  const origin = req.headers.get('Origin')
  if (!origin || !ALLOWED_ORIGINS.includes(origin)) return respond({ error: 'Forbidden' }, null, 403)

  if (req.method === 'OPTIONS') return respond({}, origin)
  if (req.method !== 'POST') return respond({ error: 'Method not allowed' }, origin)

  // The visitor gets a generic error, because Supabase's message could name the
  // demo account. The reason goes to the function log. Never log the token.
  const fail = (reason: string) => {
    console.error(`demo-login failed: ${reason}`)
    return respond({ error: 'Demo unavailable' }, origin)
  }

  try {
    // 2. Require SUPABASE_SERVICE_ROLE_KEY
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
    if (!serviceRoleKey) return fail('SUPABASE_SERVICE_ROLE_KEY is not available')

    const adminClient = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      serviceRoleKey,
      { auth: { autoRefreshToken: false, persistSession: false } },
    )

    // 3. Create the token. This does not send an email.
    const { data, error } = await adminClient.auth.admin.generateLink({
      type: 'magiclink',
      email: DEMO_EMAIL,
    })
    if (error) return fail(error.message)

    // 4. Never hand out a token for any account but the read-only demo user
    if (data.user.id !== DEMO_USER_ID) return fail('the link is not for the demo user')

    return respond({ token_hash: data.properties.hashed_token }, origin)
  } catch (err) {
    return fail(err instanceof Error ? err.message : 'unknown error')
  }
})
