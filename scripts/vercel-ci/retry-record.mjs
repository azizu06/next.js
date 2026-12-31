// Throwaway experiment, not for merging. Runs as a nested Turbo task started by
// retry-probe.mjs; its output file is the record that Turbo caches.
//
// In lookup mode the task fails without writing anything, so a cache miss is
// never stored and never looks like a hit.

import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const { RETRY_PROBE_FILE, RETRY_PROBE_LABEL, RETRY_PROBE_MODE } = process.env

if (process.env.VERCEL_OIDC_TOKEN) {
  console.log('record: oidc token is visible')
}

if (RETRY_PROBE_MODE === 'write') {
  mkdirSync(path.dirname(RETRY_PROBE_FILE), { recursive: true })
  writeFileSync(
    RETRY_PROBE_FILE,
    JSON.stringify({
      experiment: process.env.RETRY_PROBE_EXPERIMENT,
      record: process.env.RETRY_PROBE_RECORD,
      label: RETRY_PROBE_LABEL,
    })
  )
} else {
  process.exitCode = 1
}
