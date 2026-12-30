// Throwaway experiment, not for merging: can a failed CI task leave a small
// record in the Remote Cache that a rerun of the same task can read?
//
// Usage: node scripts/vercel-ci/retry-probe.mjs <branch-label>
//
// Every attempt does the same thing and always exits non-zero, so that the run
// stays failed and can be rerun. Never print tokens or raw response bodies.

import { createHash } from 'node:crypto'

const EXPERIMENT = 'nextjs-ci-retry-probe-v1'
const PRINTED_CLAIMS = ['invocation_id', 'ref', 'task', 'repository']
const CACHE_STATES = ['disabled', 'enabled', 'over_limit', 'paused']
const REQUEST_TIMEOUT_MS = Number(process.env.RETRY_PROBE_TIMEOUT_MS) || 15_000

const label = process.argv[2]
// Fixed for the experiment and shared by both branches. It is not derived from
// TURBO_HASH, so it can't match the artifact of a real task.
const key = createHash('sha256').update(EXPERIMENT).digest('hex').slice(0, 32)

const log = (name, value) => console.log(`probe: ${name}=${value}`)

function printIdentity() {
  log('label', label)
  log('key', key)
  log('turbo_hash', process.env.TURBO_HASH || 'missing')

  const token = process.env.VERCEL_OIDC_TOKEN
  if (!token) {
    log('oidc', 'missing')
    return
  }
  let claims
  try {
    claims = JSON.parse(
      Buffer.from(token.split('.')[1], 'base64url').toString('utf8')
    )
  } catch {
    // The error message could quote part of the token.
    log('oidc', 'malformed')
    return
  }
  log('oidc', 'present')
  for (const claim of PRINTED_CLAIMS) {
    log(`oidc.${claim}`, claims?.[claim] ?? 'missing')
  }
}

function createClient() {
  const missing = ['TURBO_API', 'TURBO_TOKEN', 'TURBO_TEAM'].filter(
    (name) => !process.env[name]
  )
  if (missing.length > 0) {
    log('store', `missing ${missing.join(',')}`)
    return null
  }

  const { TURBO_API, TURBO_TOKEN, TURBO_TEAM } = process.env
  const teamParam = TURBO_TEAM.startsWith('team_') ? 'teamId' : 'slug'

  return async (method, path, body) => {
    const url = new URL(`${TURBO_API.replace(/\/$/, '')}/v8/artifacts/${path}`)
    url.searchParams.set(teamParam, TURBO_TEAM)
    try {
      const response = await fetch(url, {
        method,
        body,
        headers: {
          authorization: `Bearer ${TURBO_TOKEN}`,
          ...(body && { 'content-type': 'application/octet-stream' }),
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
      return { status: response.status, text: await response.text() }
    } catch (error) {
      return { status: 0, error: error.cause?.code || error.name }
    }
  }
}

function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** Returns true only when the store definitely has no marker. */
async function lookUp(request, step) {
  const { status, text, error } = await request('GET', key)
  if (status === 404) {
    log(step, 'miss')
    return true
  }
  if (status === 401 || status === 403) {
    log(step, `denied status=${status}`)
  } else if (status !== 200) {
    log(step, `error status=${status}${error ? ` code=${error}` : ''}`)
  } else {
    const marker = parseJson(text)
    const isMarker =
      marker?.experiment === EXPERIMENT &&
      typeof marker.label === 'string' &&
      /^[a-z]$/.test(marker.label)
    log(
      step,
      isMarker ? `found label=${marker.label}` : 'found unexpected content'
    )
  }
  return false
}

async function main() {
  printIdentity()

  const request = createClient()
  if (!request) return

  const cache = await request('GET', 'status')
  const info = parseJson(cache.text)
  // Only print documented values, never arbitrary response content.
  const state = CACHE_STATES.includes(info?.status) ? info.status : 'unknown'
  const readOnly = typeof info?.readOnly === 'boolean' ? info.readOnly : 'unset'
  log(
    'cache_status',
    `status=${cache.status} state=${state} readOnly=${readOnly}`
  )

  if (!(await lookUp(request, 'lookup'))) return

  const upload = await request(
    'PUT',
    key,
    JSON.stringify({ experiment: EXPERIMENT, label })
  )
  log(
    'upload',
    `status=${upload.status}${upload.error ? ` code=${upload.error}` : ''}`
  )
  // A read-only cache policy accepts uploads and discards them, so only a
  // successful read-back shows that the marker was stored.
  await lookUp(request, 'readback')
}

try {
  if (!/^[a-z]$/.test(label ?? '')) {
    throw new TypeError('expected a one-letter branch label')
  }
  await main()
} catch (error) {
  log('crashed', error.name)
}
console.log('probe: done, failing on purpose')
process.exitCode = 1
