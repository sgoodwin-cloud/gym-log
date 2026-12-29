// Checks that the live app and its database are working. Run by .github/workflows/keep-awake.yml.
//
// It opens the real app, reads the Supabase address and publishable key out of it (both are public:
// every visitor's browser downloads them), then asks the database a question. That keeps the free
// database from being paused for lack of use, and means nothing needs storing in GitHub.

const site = process.env.SITE_URL ?? 'https://sgoodwin-cloud.github.io/gym-log/'
const waits = (process.env.RETRY_SECONDS ?? '5,15,30,60').split(',').map(Number)

async function get(url, headers = {}) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(20000) })
  return { status: response.status, text: await response.text() }
}

async function check() {
  const page = await get(site)
  if (page.status !== 200) throw new Error(`The app's page answered with error ${page.status}.`)

  const scripts = [...page.text.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => new URL(m[1], site).href)
  const code = (await Promise.all(scripts.map((src) => get(src)))).map((s) => s.text).join('\n')
  const address = process.env.SUPABASE_ADDRESS ?? code.match(/https:\/\/[a-z0-9]{20}\.supabase\.co/)?.[0]
  const key = code.match(/sb_publishable_[\w-]+/)?.[0] ?? code.match(/eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+/)?.[0]
  if (!address || !key) throw new Error('The live app has no Supabase address or key in it. Check app.js.')

  const login = await get(`${address}/auth/v1/health`, { apikey: key })
  if (login.status !== 200) throw new Error(`The sign-in service answered with error ${login.status}.`)

  // This isn't signed in, so the right answer is the database itself refusing (code 42501).
  // Anything else means the question never reached the database, or strangers can read it.
  const data = await get(`${address}/rest/v1/sessions?select=id&limit=1`, { apikey: key, 'Accept-Profile': 'gym' })
  if (!data.text.includes('"42501"')) {
    throw new Error(`The database gave an unexpected answer (status ${data.status}).`)
  }
}

for (let tries = 0; ; tries++) {
  try {
    await check()
    console.log('Gym Log is up: the app, sign-in and database all answered.')
    break
  } catch (problem) {
    const reason = problem.cause?.code ? `${problem.message} (${problem.cause.code})` : problem.message
    console.log(`Try ${tries + 1} failed: ${reason}`)
    if (tries >= waits.length) {
      process.exitCode = 1
      break
    }
    await new Promise((done) => setTimeout(done, waits[tries] * 1000))
  }
}
