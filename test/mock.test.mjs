/**
 * Mock-context test for the lid-keep-awake Host half.
 *
 * No real DSH Host is involved: the fake context answers `get`, `on`, `effect`
 * and `logger`, and fakes the `sessions` / `agents` / `jobs` / `connection`
 * services. The test runs the real `apply()` with a 40 ms tick and asserts the
 * heartbeat file contents, which are exactly the contract the root watchdog
 * depends on.
 *
 * The jobs fixtures follow DSH 0.4.1: a foreground shell call registers an
 * *attached* job (`attached: true`) and only enters the background roster after
 * `detached`; job events carry a `JobEvent` payload, and `output`/`progress`
 * commits do not change membership.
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

// Exact Fetch routes the Host half registers (DSH 0.4.1 `connection.fetch`):
// { path, methods, requestBody, fetch(request) }, returning a disposer.
const routes = []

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
  connection: {
    fetch: {
      register: (route) => {
        routes.push(route)
        return () => {}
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

// 0. The indicator route still uses the 0.4.1 connection.fetch exact-route
// contract: absolute /api path, GET, buffered body, Request -> Response.
assert.equal(routes.length, 1, 'the state route must be registered on connection.fetch')
const route = routes[0]
assert.equal(route.path, '/api/lid-keep-awake.state')
assert.deepEqual([...route.methods], ['GET'])
assert.equal(route.requestBody, 'buffered')
assert.equal(typeof route.fetch, 'function')
const response = await route.fetch(new Request('http://127.0.0.1/api/lid-keep-awake.state'))
assert.equal(response.status, 200)
assert.match(response.headers.get('content-type'), /^application\/json/)
const snapshot = await response.json()
assert.equal(snapshot.ok, true)
assert.equal(snapshot.routeRegistered, true)
await sleep(100)
assert.equal(status().ui.route.registered, true, 'status must report the registered route')
assert.equal(status().ui.route.transport, 'connection.fetch')
assert.equal(status().ui.polls, 1, 'a state poll must be counted')
assert.equal(status().version, JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version, 'status must carry the plugin version')

// 1. The live agent status is the authority.
agent.status = 'running'
emit('session/event', session, { type: 'turn/start' })
await sleep(220)
assert.ok(heartbeat() > Math.floor(Date.now() / 1000) - 5, 'a running agent must hold the heartbeat')
assert.equal(status().active, true, 'status must report active')
assert.equal(status().busy.agents, 1, 'the running turn must be counted')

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
jobListener?.({ type: 'registered', job: { id: 'job-1', status: 'running' } })
await sleep(220)
assert.ok(heartbeat() > 0, 'a running background job must hold the heartbeat')
assert.equal(status().busy.jobs, 1, 'a background job must be counted')

runningJobs = []
jobListener?.({ type: 'settled', job: { id: 'job-1', status: 'completed' } })
await sleep(320)
assert.equal(heartbeat(), 0, 'settled jobs must release')
assert.equal(status().busy.jobs, 0)

// 5. DSH 0.4.x job feed: `output` and `progress` are not membership changes,
// so they must not trigger the authoritative walk between lifecycle commits.
runningJobs = [{ id: 'job-2', status: 'running' }]
jobListener?.({ type: 'output', id: 'job-2', owner: 'session-1', total: 12 })
jobListener?.({ type: 'progress', job: { id: 'job-2', status: 'running' } })
await sleep(180)
assert.equal(heartbeat(), 0, 'output/progress events alone must not trigger a rescan')
assert.equal(status().busy.jobs, 0)
// The next real lifecycle commit still refreshes the authority.
jobListener?.({ type: 'registered', job: { id: 'job-2', status: 'running' } })
await sleep(220)
assert.ok(heartbeat() > 0, 'a lifecycle event must trigger the rescan')
assert.equal(status().busy.jobs, 1)
runningJobs = []
jobListener?.({ type: 'settled', job: { id: 'job-2', status: 'completed' } })
await sleep(320)
assert.equal(heartbeat(), 0)

// 6. DSH 0.4.x foreground shell calls are registered as attached jobs. They
// stay out of the background roster while attached; the owning agent turn
// covers their work instead.
runningJobs = [{ id: 'job-fg', status: 'running', attached: true }]
jobListener?.({ type: 'registered', job: { id: 'job-fg', status: 'running', attached: true } })
await sleep(220)
assert.equal(heartbeat(), 0, 'an attached foreground job alone must not hold the machine')
assert.equal(status().busy.jobs, 0, 'an attached foreground job must not count as a background job')
// Force a full rescan while the attached job is listed: it must still be
// excluded by `rescan`, not only by the event filter.
jobListener?.({ type: 'removed', job: { id: 'job-other', status: 'completed' } })
await sleep(180)
assert.equal(heartbeat(), 0)
assert.equal(status().busy.jobs, 0)

// Timeout promotion clears `attached` and announces `detached`: the job now
// belongs to the background roster and must hold.
runningJobs = [{ id: 'job-fg', status: 'running' }]
jobListener?.({ type: 'detached', job: { id: 'job-fg', status: 'running' } })
await sleep(220)
assert.ok(heartbeat() > 0, 'a detached job must hold the heartbeat')
assert.equal(status().busy.jobs, 1, 'a detached job must be counted')
runningJobs = []
jobListener?.({ type: 'removed', job: { id: 'job-fg', status: 'completed' } })
await sleep(320)
assert.equal(heartbeat(), 0, 'removing the settled job must release')

// 7. Manual compaction bracket: maintenance has no turn and no status
// transition, so the bracket alone has to hold.
emit('session/event', session, { type: 'compaction/start' })
await sleep(220)
assert.ok(heartbeat() > 0, 'an open compaction bracket must hold the heartbeat')
assert.equal(status().busy.compactions, 1)

emit('session/event', session, { type: 'compaction/end' })
await sleep(320)
assert.equal(heartbeat(), 0, 'closing the compaction bracket must release')

// 8. A disposed agent must not leave its turn pinned in the busy set.
agent.status = 'running'
emit('session/event', session, { type: 'turn/start' })
await sleep(220)
assert.ok(heartbeat() > 0)
agent.status = 'idle'
turnOpen = false
emit('agent/disposed', { agent })
await sleep(320)
assert.equal(heartbeat(), 0, 'agent/disposed must clear the disposed agent from the busy set')
assert.equal(status().busy.agents, 0)

rmSync(stateDir, { recursive: true, force: true })
console.log('mock test: ok')
process.exit(0)
