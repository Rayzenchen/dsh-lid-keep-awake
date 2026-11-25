/**
 * Mock-context test for the lid-keep-awake Host half.
 *
 * No real DSH Host is involved: the fake context answers `get`, `on`, `effect`
 * and `logger`, and fakes the `sessions` / `agents` / `jobs` services. The test
 * runs the real `apply()` with a 40 ms tick and asserts the heartbeat file
 * contents, which are exactly the contract the root watchdog depends on.
 *
 * Run with: node --test test/mock.test.mjs   (or: node test/mock.test.mjs)
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const stateDir = mkdtempSync(join(tmpdir(), 'dsh-lid-keep-awake-test-'))
process.env.DSH_LID_KEEP_AWAKE_DIR = stateDir
process.env.DSH_LID_KEEP_AWAKE_TICK_MS = '40'

const session = { id: 'session-1' }
let turnOpen = false
let runningJobs = []
let jobListener

// `status` mirrors the live Agent: 'running' / 'idle'. Setting it to
// `undefined` exercises the turn-boundary fallback used by older Hosts.
const agent = { id: 'session-1', session, status: 'idle' }

const services = {
  sessions: { list: () => [session] },
  agents: {
    list: () => [agent],
    turnBoundaryOf: () => ({ openTurnStartSeq: turnOpen ? 7 : null }),
  },
  jobs: {
    list: (caller) => (caller === undefined ? [] : caller === 'session-1' ? runningJobs : []),
    events: {
      subscribe: (_filter, listener) => {
        jobListener = listener
        return () => {
          jobListener = undefined
        }
      },
    },
  },
}

const handlers = new Map()
const ctx = {
  get: (name) => services[name],
  on: (event, handler) => {
    const list = handlers.get(event) ?? []
    list.push(handler)
    handlers.set(event, list)
    return () => {}
  },
  effect: (callback) => {
    const disposer = callback()
    return typeof disposer === 'function' ? disposer : () => {}
  },
  logger: { info: () => {}, warn: () => {} },
}

function emit(event, ...payload) {
  for (const handler of handlers.get(event) ?? []) handler(...payload)
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const heartbeat = () => Number(readFileSync(join(stateDir, 'heartbeat'), 'utf8'))
const status = () => JSON.parse(readFileSync(join(stateDir, 'status.json'), 'utf8'))

const { apply } = await import('../index.js')
apply(ctx, { enabled: true, graceSeconds: 0, minBatteryPercent: 0, maxHoldHours: 0, reconcileSeconds: 30, debug: false })

// Startup with no activity must leave the heartbeat at 0.
assert.equal(heartbeat(), 0, 'idle at startup must not hold')

// 1. The live agent status is the authority.
agent.status = 'running'
emit('session/event', session, { type: 'turn/start' })
await sleep(220)
assert.ok(heartbeat() > Math.floor(Date.now() / 1000) - 5, 'a running agent must hold the heartbeat')
assert.equal(status().active, true, 'status must report active')
assert.equal(status().version, JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version, 'status must carry the plugin version')

// 2. A stale open turn (a crashed/interrupted session log) must NOT pin the
// machine when the live agent says it is idle.
agent.status = 'idle'
turnOpen = true
emit('subagent/start', {}) // forces a rescan
await sleep(300)
assert.equal(heartbeat(), 0, 'an idle agent with a leftover open turn must release')

// 3. Fallback path: no live status, so the turn boundary decides.
agent.status = undefined
emit('subagent/start', {}) // rescan, turnOpen is still true
await sleep(220)
assert.ok(heartbeat() > 0, 'without agent.status the open turn must hold')
turnOpen = false
emit('subagent/end', {})
await sleep(320)
assert.equal(heartbeat(), 0, 'fallback must release when the turn closes')
agent.status = 'idle'

// 4. Background job path: a job has no agent turn, but must still hold.
runningJobs = [{ id: 'job-1', status: 'running' }]
jobListener?.()
await sleep(220)
assert.ok(heartbeat() > 0, 'a running job must hold the heartbeat')

runningJobs = []
jobListener?.()
await sleep(320)
assert.equal(heartbeat(), 0, 'settled jobs must release')

// 5. Manual compaction bracket: maintenance has no turn and no status
// transition, so the bracket alone has to hold.
emit('session/event', session, { type: 'compaction/start' })
await sleep(220)
assert.ok(heartbeat() > 0, 'an open compaction bracket must hold the heartbeat')

emit('session/event', session, { type: 'compaction/end' })
await sleep(320)
assert.equal(heartbeat(), 0, 'closing the compaction bracket must release')

rmSync(stateDir, { recursive: true, force: true })
console.log('mock test: ok')
process.exit(0)
