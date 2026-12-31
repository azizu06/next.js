// Throwaway experiment, not for merging: can a nested Turbo task that succeeds
// inside a failing CI task leave a small record that a rerun restores?
//
// Every attempt does the same thing and always exits non-zero, so that the run
// stays failed and can be rerun. Never print tokens or raw nested output.

import { spawnSync } from 'node:child_process'
import { readFileSync, rmSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'

const EXPERIMENT = 'nextjs-ci-retry-probe-v2'
const RECORD_FILE = '.retry-probe/record.json'
// The branches have identical files, so that nested hashes match. Only the
// (unhashed) label tells their records apart.
const LABELS = {
  'refs/heads/fleet/ci-retry-probe-a': 'a',
  'refs/heads/fleet/ci-retry-probe-b': 'b',
}
const READBACK_ATTEMPTS = 3
const READBACK_DELAY_MS = Number(process.env.RETRY_PROBE_DELAY_MS) || 3_000
const NESTED_TIMEOUT_MS = 60_000

const log = (name, value) => console.log(`probe: ${name}=${value}`)

function readClaims() {
  try {
    const payload = process.env.VERCEL_OIDC_TOKEN.split('.')[1]
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) ?? {}
  } catch {
    // The error message could quote part of the token.
    return {}
  }
}

function readRecord(name) {
  let content
  try {
    content = readFileSync(RECORD_FILE, 'utf8')
  } catch {
    return null
  }
  try {
    const { experiment, record, label } = JSON.parse(content)
    if (
      experiment === EXPERIMENT &&
      record === name &&
      Object.values(LABELS).includes(label)
    ) {
      return `found label=${label}`
    }
  } catch {}
  return 'error unexpected content'
}

function runNested({ name, scope, label, mode }) {
  rmSync(RECORD_FILE, { force: true })

  const env = {
    ...process.env,
    RETRY_PROBE_EXPERIMENT: EXPERIMENT,
    RETRY_PROBE_RECORD: name,
    RETRY_PROBE_SCOPE: scope,
    RETRY_PROBE_FILE: RECORD_FILE,
    RETRY_PROBE_LABEL: label,
    RETRY_PROBE_MODE: mode,
  }
  delete env.VERCEL_OIDC_TOKEN

  const start = Date.now()
  const result = spawnSync(
    'turbo',
    [
      'run',
      'ci:retry-record',
      // Leaving out `local` disables the local cache: a hit is a remote hit.
      `--cache=remote:${mode === 'write' ? 'rw' : 'r'}`,
      '--output-logs=full',
      '--ui=stream',
    ],
    { env, encoding: 'utf8', timeout: NESTED_TIMEOUT_MS }
  )
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  const [, cache = 'unknown', hash = 'unknown'] =
    output.match(/cache (hit|miss)[^\n]*? ([0-9a-f]{16})\b/) ?? []

  const isRemoteEnabled = /remote caching enabled/i.test(output)

  return {
    exitCode: result.status,
    cache,
    isRemoteEnabled,
    details: [
      `cache=${cache}`,
      `hash=${hash}`,
      `remote=${isRemoteEnabled ? 'enabled' : 'not-enabled'}`,
      `warnings=${(output.match(/WARNING/g) ?? []).length}`,
      `ms=${Date.now() - start}`,
      ...(output.includes('oidc token is visible') ? ['oidc-visible'] : []),
      ...(result.error ? [`error=${result.error.code}`] : []),
    ].join(' '),
  }
}

/**
 * Returns true only for a miss while Turbo reports a working remote cache. Turbo
 * itself reports a failed download as a miss, so that can't be told apart here.
 */
function lookUp(record, step) {
  const nested = runNested({ ...record, mode: 'lookup' })
  const found = nested.cache === 'hit' ? readRecord(record.name) : null
  const isMiss =
    nested.isRemoteEnabled && nested.cache === 'miss' && nested.exitCode === 1
  log(
    `${record.name}.${step}`,
    `${found ?? (isMiss ? 'miss' : 'error')} ${nested.details}`
  )
  return isMiss
}

async function probe(record) {
  if (!lookUp(record, 'lookup')) return

  const { exitCode, details } = runNested({ ...record, mode: 'write' })
  log(`${record.name}.write`, `exit=${exitCode} ${details}`)

  for (let attempt = 1; attempt <= READBACK_ATTEMPTS; attempt++) {
    if (attempt > 1) await sleep(READBACK_DELAY_MS)
    if (!lookUp(record, `readback${attempt}`)) return
  }
}

async function main() {
  const { ref, invocation_id: runId } = readClaims()
  const label = Object.hasOwn(LABELS, ref) ? LABELS[ref] : undefined
  const hasRunId = typeof runId === 'string' && /^\w+$/.test(runId)

  log('label', label ?? 'unknown')
  log('invocation_id', hasRunId ? runId : 'missing')
  log('turbo_hash', process.env.TURBO_HASH || 'missing')
  if (!label || !hasRunId) return

  await probe({ name: 'shared', scope: 'shared', label })
  await probe({ name: 'run-scoped', scope: runId, label })
}

try {
  await main()
} catch (error) {
  log('crashed', error.name)
}
rmSync(RECORD_FILE, { force: true })
console.log('probe: done, failing on purpose')
process.exitCode = 1
