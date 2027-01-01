/**
 * Host half of `@local/dsh-lid-keep-awake`.
 *
 * Purpose: while any DSH work is running — a root agent turn, a subagent, an
 * Agent Teams member, a background job, or a manual compaction — keep macOS
 * from sleeping *including while the lid is closed*, so a long run is not
 * interrupted and the network stays up. When DSH goes idle, normal lid-close
 * sleep comes back.
 *
 * ## Why this is not just `caffeinate`
 *
 * `caffeinate` (and every "keep awake" DSH plugin built on it) holds a
 * power assertion that only stops *idle* system sleep. Closing the lid is a
 * separate trigger: on battery macOS ignores assertions for it, and even on AC
 * it needs the clamshell mode setup (external display, power, input device).
 * The only supported switch for "lid closed, keep running" is the root-only
 * `pmset -a disablesleep 1` (what Amphetamine's closed-display mode and similar
 * tools use under the hood). A DSH plugin runs as the logged-in user, so it
 * cannot flip that bit itself.
 *
 * ## The split: heartbeat here, enforcement in a root watchdog
 *
 *  - This plugin (user process) *detects* work and refreshes
 *    `~/.dsh/lid-keep-awake/heartbeat`, a file containing the epoch second
 *    until which the machine should stay awake.
 *  - A small root LaunchDaemon (`ai.deepseek.dsh-lid-keepawake`, installed once
 *    by `scripts/setup.mjs`) polls that file every 5 s, keeps
 *    `pmset -a disablesleep 1` while the deadline is in the future, and puts it
 *    back to `0` when the deadline lapses.
 *
 * The split is what makes the feature crash-safe. If DSH is SIGKILLed, the
 * heartbeat goes stale and the daemon gives sleep back within the TTL; no
 * cleanup code has to run. The daemon also only clears a flag it set itself
 * (marker file under `/Library/Application Support/dsh-lid-keepawake`), so a
 * user who deliberately had `disablesleep 1` before this plugin existed keeps
 * it. If the helper is not installed, the plugin degrades to a `caffeinate -i`
 * fallback (idle sleep only) and says so in the log.
 *
 * ## What counts as "running"
 *
 *  - a live session with an open turn (`agents.turnBoundaryOf(session)`); this
 *    includes subagents and Agent Teams members, which are Agents too;
 *  - a live background job in `running`/`stopping` state (`jobs.list`);
 *  - an open manual-compaction bracket (`compaction/start` … `compaction/end`),
 *    which runs in the `maintenance` phase and therefore has no open turn;
 *  - a recently seen `subagent/start` … `subagent/end` lifecycle event (kept
 *    awake through the short gaps between delegated runs).
 *
 * DSH 0.4 registers a foreground shell call as an *attached* job
 * (`job.attached === true`) so a timeout can promote it to the background
 * roster through `jobs.detach()`. An attached job is not a background job: its
 * work is already covered by the owning agent's open turn, and its `output`
 * events only advance the ring. Only jobs without `attached` count here; once
 * `detached` clears the flag, the promoted job is counted.
 *
 * Events are the primary signal; a periodic re-scan covers plugin reloads,
 * missed transitions, and jobs whose events raced this plugin's startup.
 *
 * ## Safety
 *
 *  - Heartbeat TTL (45 s) > daemon poll (5 s): a dead DSH loses the lock fast.
 *  - `minBatteryPercent` (default 10) gives sleep back on battery before a
 *    closed lid can drain the machine flat; set it to 0 to disable.
 *  - Everything that can throw is contained: a failed read degrades to "not
 *    active", never to a wedged plugin or a profile that fails to load.
 */

import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Cordis plugin name; also the Loader row id in `cordis.patch.yml`. */
export const name = 'dsh-lid-keep-awake'

/** Bumped with the package version; mirrored into `status.json`. */
const PLUGIN_VERSION = '1.0.3'

/** Log prefix, so the Harness log lines are greppable. */
const LOG = 'lid-keep-awake'

/** Standard Schema interface key, read by cordis `resolveConfig`. */
const STANDARD_SCHEMA = '~standard'

/** LaunchDaemon identity installed by `scripts/setup.mjs`. */
const HELPER_LABEL = 'ai.deepseek.dsh-lid-keepawake'
const HELPER_PLIST = `/Library/LaunchDaemons/${HELPER_LABEL}.plist`
/** Version marker the installer writes; used to flag a helper older than the plugin. */
const HELPER_VERSION_PATH = '/usr/local/libexec/dsh-lid-keepawake/VERSION'

/**
 * Exact Fetch route the Web UI indicator polls. It is registered on
 * `connection.fetch` — the carrier-neutral exact-route registry the Desktop
 * shell dispatches page fetches through, and the Web bridge serves under the
 * shared `/api` channel — not on `webServer`, whose routes are unreachable
 * from the Electron page. The carrier authenticates the request.
 */
const STATE_ROUTE_PATH = '/api/lid-keep-awake.state'

/**
 * How long one heartbeat stays valid. The daemon polls every 5 s, so a killed
 * DSH releases sleep within ~TTL + 5 s.
 */
const HEARTBEAT_TTL_SECONDS = 45

/**
 * How often the plugin re-evaluates activity and refreshes the heartbeat.
 * `DSH_LID_KEEP_AWAKE_TICK_MS` exists so the mock test can run fast; it is not
 * meant for user configuration (that is `reconcileSeconds` for the slow scan).
 */
const TICK_MS = positiveInteger(process.env.DSH_LID_KEEP_AWAKE_TICK_MS, 4000)

/**
 * Where the heartbeat and the human-readable status live. The setup script
 * embeds the same heartbeat path into the root watchdog, so this must not move
 * after installation without re-running setup. `DSH_LID_KEEP_AWAKE_DIR` is a
 * test hook only.
 */
const STATE_DIR = process.env.DSH_LID_KEEP_AWAKE_DIR ?? join(homedir(), '.dsh', 'lid-keep-awake')
const HEARTBEAT_PATH = join(STATE_DIR, 'heartbeat')
const STATUS_PATH = join(STATE_DIR, 'status.json')

/** Parsed-but-valid numbers only. */
function positiveInteger(raw, fallback) {
  const value = Number(raw)
  return Number.isInteger(value) && value > 0 ? value : fallback
}

/**
 * The tunable surface, with the default each field falls back to when the
 * row's `config` omits it.
 */
const FIELDS = {
  /** Master switch. */
  enabled: { kind: 'boolean', fallback: true },
  /** Stay awake this long after the last activity, to avoid flapping between steps. */
  graceSeconds: { kind: 'integer', fallback: 30, min: 0 },
  /** On battery, give sleep back at/below this percentage. `0` disables the guard. */
  minBatteryPercent: { kind: 'integer', fallback: 10, min: 0 },
  /**
   * Hard ceiling for one continuous hold. `0` disables it. This is a fail-safe:
   * if activity detection ever gets stuck, the machine must not stay awake for
   * days while its lid is closed.
   */
  maxHoldHours: { kind: 'integer', fallback: 12, min: 0 },
  /** Safety re-scan interval; lifecycle events are the primary signal. */
  reconcileSeconds: { kind: 'integer', fallback: 30, min: 5 },
  /** Log every evaluation instead of only transitions. */
  debug: { kind: 'boolean', fallback: false },
}

const FIELD_NAMES = new Set(Object.keys(FIELDS))

/**
 * Validate one row's `config`, fail-loud on unknown keys or wrong types: a typo
 * in `cordis.patch.yml` that silently does nothing is the expensive failure.
 * @param input - the row's raw `config` value, possibly `undefined`.
 * @returns `{ value }` with every field defaulted, or `{ issues }`.
 */
function validateConfig(input) {
  const raw = input === undefined || input === null ? {} : input
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { issues: [{ message: 'config must be a mapping', path: [] }] }
  }
  const issues = []
  for (const key of Object.keys(raw)) {
    if (!FIELD_NAMES.has(key)) issues.push({ message: `unknown config key "${key}"`, path: [key] })
  }
  const value = {}
  for (const [key, spec] of Object.entries(FIELDS)) {
    const given = Object.hasOwn(raw, key) ? raw[key] : spec.fallback
    if (spec.kind === 'boolean') {
      if (typeof given !== 'boolean') issues.push({ message: `\`${key}\` must be a boolean`, path: [key] })
      else value[key] = given
      continue
    }
    if (!Number.isInteger(given) || given < spec.min) {
      issues.push({ message: `\`${key}\` must be an integer >= ${spec.min}`, path: [key] })
      continue
    }
    value[key] = given
  }
  return issues.length > 0 ? { issues } : { value }
}

/** The row's Config, in the Standard Schema shape cordis reads. */
export const Config = {
  [STANDARD_SCHEMA]: {
    version: 1,
    vendor: name,
    validate: validateConfig,
  },
}

/**
 * Atomically replace a small UTF-8 file: write a sibling temp file, then rename
 * it over the target, so a reader never sees a half-written heartbeat.
 * @returns whether the write succeeded.
 */
function writeFileAtomic(path, text) {
  const tmp = `${path}.${process.pid}.tmp`
  try {
    mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 })
    writeFileSync(tmp, text)
    renameSync(tmp, path)
    return true
  } catch {
    return false
  }
}

/**
 * Install the listeners and the heartbeat loop.
 * @param ctx - plugin context; listeners and timers are scoped to it and disposed with it.
 * @param config - the row's config, already validated and defaulted by {@link Config}.
 */
export function apply(ctx, config) {
  /**
   * Why this row cannot enforce anything, or `null` when it can. Such a row
   * still serves the indicator route so the page hides the badge instead of
   * logging a 404 every two seconds.
   */
  const unsupportedReason = process.platform !== 'darwin'
    ? `unsupported-platform:${process.platform}`
    : config.enabled !== true
      ? 'disabled-by-config'
      : null

  // #region state

  /** Live sessions with an open agent turn, by session id. */
  let busyTurns = new Set()
  /** Live sessions with an open manual-compaction bracket, by session id. */
  let compactionSessions = new Set()
  /** Background jobs in `running`/`stopping` state, by job id. */
  let runningJobs = new Set()

  /** Last time real activity was observed (for `graceSeconds`). */
  let lastActivityAt = 0
  /** When the current continuous hold started (for `maxHoldHours`), or 0. */
  let heldSince = 0
  /** Set once `maxHoldHours` forces a release; cleared when DSH goes fully idle. */
  let capped = false
  /** Latest per-agent snapshot, written to `status.json` for diagnosis. */
  let lastScan = { at: 0, agents: [] }
  /**
   * Proof the Web UI indicator is actually polling: a page that has never
   * loaded the client half leaves both at zero. Kept in `status.json` so the
   * feature can be verified without browser control.
   */
  let uiPolls = 0
  let uiLastPollAt = 0
  /** Whether the indicator's loopback route is registered, and why not. */
  let routeState = { registered: false, error: null, transport: null }
  /**
   * The real `SleepDisabled` flag read back from power management, and when it
   * was read. The client only paints green when this is `true`; while the
   * daemon is still taking over (up to one 5 s poll) it stays in the neutral
   * "taking over" state instead of claiming safety it has not verified.
   */
  let sleepDisabled = null
  let sleepDisabledAt = 0
  /** Whether the plugin believes the machine is currently kept awake. */
  let engaged = false
  /**
   * Set when this fiber is disposed. A pending `scheduleTick` callback may fire
   * after the cleanup ran; without this flag it would re-engage and write a
   * fresh 45 s heartbeat with no timer left to release it.
   */
  let disposed = false
  /** Value we last wrote to the heartbeat file, or `undefined` before the first write. */
  let lastHeartbeatWritten

  /** The degraded `caffeinate` fallback child, if one is held. */
  let caffeinate
  /** Whether the root watchdog is installed and currently loaded. */
  let helperLoaded = false
  /** Version the installed watchdog reported, or `null` when unknown. */
  let helperVersion = null
  /** Cached `pmset -g batt` reading. */
  let battery = { known: false, onBattery: false, percent: null, at: 0 }
  /** Coalescing timer for immediate re-evaluation after an event. */
  let soonTimer
  /** Rate-limit flags for warnings that could otherwise repeat every tick. */
  let warnedNoHelper = false
  let warnedBattery = false
  let warnedHeartbeatWrite = false

  function info(message) {
    ctx.logger?.info?.(`[${LOG}] ${message}`)
  }
  function warn(message) {
    ctx.logger?.warn?.(`[${LOG}] ${message}`)
  }
  function debug(message) {
    if (config.debug) ctx.logger?.info?.(`[${LOG}] ${message}`)
  }

  // A Host that cannot enforce this feature still answers the indicator
  // route: the page hides the badge instead of polling a 404 forever.
  if (unsupportedReason !== null) {
    if (unsupportedReason === 'disabled-by-config') writeFileAtomic(HEARTBEAT_PATH, '0')
    registerStateRoute()
    writeStatus(Date.now(), 0)
    info(
      unsupportedReason === 'disabled-by-config'
        ? 'disabled by config; heartbeat cleared and the indicator hidden'
        : `skipped: macOS only (current platform: ${process.platform})`,
    )
    return
  }

  // #endregion

  // #region heartbeat

  /**
   * Write the heartbeat when its value changed. `0` means "no assertion";
   * a positive value is the epoch second until which the daemon should hold
   * `disablesleep 1`.
   */
  function setHeartbeat(seconds) {
    if (seconds === lastHeartbeatWritten) return
    if (writeFileAtomic(HEARTBEAT_PATH, String(seconds))) {
      lastHeartbeatWritten = seconds
      return
    }
    if (!warnedHeartbeatWrite) {
      warnedHeartbeatWrite = true
      warn(`cannot write ${HEARTBEAT_PATH}; lid-close keep-awake will not work until this path is writable`)
    }
  }

  // #endregion

  // #region helper / fallback

  /** The version marker the installer wrote, trimmed, or `null`. */
  function readHelperVersion() {
    try {
      return readFileSync(HELPER_VERSION_PATH, 'utf8').trim() || null
    } catch {
      return null
    }
  }

  /** Re-read whether the root LaunchDaemon is loaded. */
  function refreshHelper() {
    helperVersion = readHelperVersion()
    if (!existsSync(HELPER_PLIST)) {
      helperLoaded = false
      return
    }
    execFile('/bin/launchctl', ['print', `system/${HELPER_LABEL}`], { timeout: 4000 }, (error) => {
      helperLoaded = error === null
      if (helperLoaded) warnedNoHelper = false
    })
  }

  /** Hold `caffeinate -i` when the privileged helper is missing, so at least idle sleep is blocked. */
  function ensureFallback() {
    if (helperLoaded) {
      stopFallback()
      return
    }
    if (!warnedNoHelper) {
      warnedNoHelper = true
      warn(
        'the root watchdog is missing or not loaded — only idle sleep can be prevented, '
          + 'so closing the lid still sleeps. Run `node scripts/setup.mjs` from the plugin package to install or repair it.',
      )
    }
    if (caffeinate !== undefined && caffeinate.exitCode === null) return
    caffeinate = spawn('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' })
    caffeinate.on('error', (error) => {
      warn(`could not start the caffeinate fallback: ${String(error)}`)
      caffeinate = undefined
    })
    caffeinate.on('exit', () => {
      caffeinate = undefined
    })
  }

  /** Drop the degraded fallback; `disablesleep` (or user sleep) no longer needs it. */
  function stopFallback() {
    const child = caffeinate
    caffeinate = undefined
    if (child !== undefined && child.exitCode === null) {
      try {
        child.kill('SIGTERM')
      } catch {
        // Already gone; nothing to do.
      }
    }
  }

  // #endregion

  // #region activity scan

  /** The live sessions known to this Host, keyed by id. */
  function liveSessions() {
    const sessions = ctx.get('sessions')
    const agents = ctx.get('agents')
    const found = new Map()
    try {
      for (const session of sessions?.list?.() ?? []) {
        if (session?.id != null) found.set(String(session.id), session)
      }
    } catch {
      // Missing store while the Host is still booting; the next scan retries.
    }
    try {
      for (const agent of agents?.list?.() ?? []) {
        const session = agent?.session
        if (session?.id != null && !found.has(String(session.id))) found.set(String(session.id), session)
      }
    } catch {
      // Same as above.
    }
    return found
  }

  /** Whether one live session has an open agent turn right now. */
  function hasOpenTurn(agents, session) {
    try {
      const boundary = agents?.turnBoundaryOf?.(session)
      return boundary != null && boundary.openTurnStartSeq != null
    } catch {
      return false
    }
  }

  /** Live agents, or `[]` when the service is unavailable. */
  function liveAgents() {
    try {
      return ctx.get('agents')?.list?.() ?? []
    } catch {
      return []
    }
  }

  /**
   * Authority scan: which agents are actually running, which jobs are live.
   *
   * `agent.status` is the live authority. The turn-boundary projection stays as
   * the fallback for a Host that does not expose it, but only for an agent that
   * really exists: a leftover open turn in a session log (an interrupted turn,
   * a crashed run) must never pin the machine awake for days.
   */
  function rescan() {
    const agents = ctx.get('agents')
    const sessions = liveSessions()
    const agentList = liveAgents()

    const nextTurns = new Set()
    const details = []
    for (const agent of agentList) {
      const id = String(agent?.id ?? '')
      if (id === '') continue
      const session = agent?.session ?? sessions.get(id)
      let status
      try {
        if (typeof agent.status === 'string') status = agent.status
      } catch {
        status = undefined
      }
      const openTurn = session === undefined ? false : hasOpenTurn(agents, session)
      const busy = status === undefined ? openTurn : status === 'running'
      if (busy) nextTurns.add(id)
      if (busy || openTurn) details.push({ id: id.slice(-8), status: status ?? 'unknown', openTurn })
    }
    busyTurns = nextTurns
    lastScan = { at: Date.now(), agents: details.slice(0, 8) }

    const jobs = ctx.get('jobs')
    const nextJobs = new Set()
    if (typeof jobs?.list === 'function') {
      const scan = (caller) => {
        let list = []
        try {
          list = jobs.list(caller)
        } catch {
          return
        }
        for (const job of list) {
          if (job == null) continue
          // DSH 0.4.x foreground shell calls are attached jobs and stay out of
          // the background roster until `jobs.detach()` promotes them. Their
          // owning agent turn is counted above, so do not count them here.
          if (job.attached === true) continue
          if (job.status !== 'running' && job.status !== 'stopping') continue
          if (job.id != null) nextJobs.add(String(job.id))
        }
      }
      scan(undefined)
      const callers = new Set(sessions.keys())
      for (const agent of agentList) {
        if (agent?.id != null) callers.add(String(agent.id))
      }
      for (const id of callers) scan(id)
    }
    runningJobs = nextJobs

    const total = busyTurns.size + compactionSessions.size + runningJobs.size
    debug(
      `rescan: ${busyTurns.size} running agent(s), ${compactionSessions.size} compaction(s), ${runningJobs.size} job(s)`,
    )
    return total
  }

  /**
   * Read the open compaction brackets of every live session once at load: a
   * manual `/compact` runs in the `maintenance` phase, which has no open turn
   * and emits no `agent/status` transition, so without this a reload in the
   * middle of one would not keep the machine awake.
   */
  function scanCompactionBrackets() {
    for (const [id, session] of liveSessions()) {
      let open = false
      try {
        for (const event of session.ownEvents?.() ?? []) {
          if (event?.type === 'compaction/start') open = true
          else if (event?.type === 'compaction/end') open = false
        }
      } catch {
        continue
      }
      if (open) compactionSessions.add(id)
    }
  }

  // #endregion

  // #region sleep decision

  /** Refresh the cached battery reading at most every 30 s. */
  function maybeRefreshBattery(now) {
    if (now - battery.at < 30_000) return
    execFile('/usr/bin/pmset', ['-g', 'batt'], { timeout: 4000 }, (error, stdout) => {
      if (error !== null) return
      const onBattery = /Battery Power/.test(stdout)
      const match = /(\d{1,3})%/.exec(stdout)
      battery = {
        known: true,
        onBattery,
        percent: match === null ? null : Number(match[1]),
        at: Date.now(),
      }
      scheduleTick()
    })
  }

  /**
   * Read the real `SleepDisabled` flag at most every 5 s while holding. This is
   * the verification behind the green badge: the daemon polls the heartbeat
   * every 5 s, so for a few seconds after work starts the flag is still 0; the
   * client shows the neutral "taking over" state until this confirms otherwise.
   */
  function refreshSleepDisabled(now) {
    if (now - sleepDisabledAt < 5000) return
    sleepDisabledAt = now
    execFile('/usr/bin/pmset', ['-g'], { timeout: 4000 }, (error, stdout) => {
      sleepDisabled = error === null ? /^\s*SleepDisabled\s+1\s*$/m.test(stdout) : null
      sleepDisabledAt = Date.now()
      scheduleTick()
    })
  }

  /** Whether the battery guard allows keeping the machine awake right now. */
  function batteryAllowsAwake() {
    if (config.minBatteryPercent <= 0) return true
    if (!battery.known || !battery.onBattery || battery.percent === null) return true
    return battery.percent > config.minBatteryPercent
  }

  /** Comparable body of the last status write, minus its liveness stamp. */
  let lastStatusComparable
  let lastStatusWrittenAt = 0

  /**
   * Write the human-readable status file. Rewrites immediately when anything
   * meaningful changed, and otherwise refreshes only the `updatedAt` stamp at
   * most every 30 s, so a 4 s tick does not write a file 20k times a day.
   */
  function writeStatus(now, busyCount) {
    const status = {
      version: PLUGIN_VERSION,
      plugin: name,
      pid: process.pid,
      active: engaged,
      busy: {
        agents: busyTurns.size,
        compactions: compactionSessions.size,
        jobs: runningJobs.size,
        total: busyCount,
      },
      hold: { since: heldSince === 0 ? null : new Date(heldSince).toISOString(), capped },
      scan: lastScan,
      ui: {
        polls: uiPolls,
        lastPollAt: uiLastPollAt === 0 ? null : new Date(uiLastPollAt).toISOString(),
        route: routeState,
      },
      mode: helperLoaded ? 'lid-closed' : 'idle-sleep-only',
      helper: { plist: existsSync(HELPER_PLIST), loaded: helperLoaded, version: helperVersion },
      observed: {
        sleepDisabled,
        at: sleepDisabledAt === 0 ? null : new Date(sleepDisabledAt).toISOString(),
      },
      battery: { ...battery },
      config: {
        graceSeconds: config.graceSeconds,
        minBatteryPercent: config.minBatteryPercent,
        maxHoldHours: config.maxHoldHours,
      },
      updatedAt: new Date(now).toISOString(),
    }
    const comparable = JSON.stringify({ ...status, updatedAt: null })
    if (comparable === lastStatusComparable && now - lastStatusWrittenAt < 30_000) return
    lastStatusComparable = comparable
    lastStatusWrittenAt = now
    try {
      writeFileAtomic(STATUS_PATH, JSON.stringify(status, null, 2))
    } catch {
      // Status is a debugging aid; failing to write it must never gate the feature.
    }
  }

  /** One evaluation: decide, then engage or release. */
  function tick() {
    if (disposed) return
    const now = Date.now()
    const busyCount = busyTurns.size + compactionSessions.size + runningJobs.size
    if (busyCount > 0) lastActivityAt = now

    const withinGrace = lastActivityAt > 0 && now - lastActivityAt <= config.graceSeconds * 1000
    const activity = busyCount > 0 || withinGrace
    const batteryOk = batteryAllowsAwake()
    const capMs = config.maxHoldHours > 0 ? config.maxHoldHours * 3_600_000 : 0

    // A hard ceiling: a detection bug must not keep the lid closed and the
    // battery draining for days. Once tripped, stay released until DSH is
    // completely idle again, so a genuinely stuck reading cannot re-arm it.
    if (capped && !activity) capped = false
    let shouldHold = activity && batteryOk
    let capHit = false
    if (shouldHold && capMs > 0) {
      if (capped) {
        shouldHold = false
        capHit = true
      } else if (heldSince > 0 && now - heldSince >= capMs) {
        capped = true
        shouldHold = false
        capHit = true
        warn(
          `held for ${config.maxHoldHours}h in a row (maxHoldHours); releasing until DSH goes fully idle`,
        )
      }
    }

    if (shouldHold) {
      if (!engaged) {
        engaged = true
        if (heldSince === 0) heldSince = now
        info(
          busyCount > 0
            ? `holding lid-closed keep-awake (${busyTurns.size} running agent(s), ${compactionSessions.size} compaction(s), ${runningJobs.size} job(s))`
            : 'holding lid-closed keep-awake during the post-activity grace period',
        )
      }
      ensureFallback()
      setHeartbeat(Math.floor(now / 1000) + HEARTBEAT_TTL_SECONDS)
      refreshSleepDisabled(now)
    } else {
      if (engaged) {
        engaged = false
        info(
          capHit
            ? `releasing keep-awake: maxHoldHours=${config.maxHoldHours} reached`
            : activity
              ? `releasing keep-awake: battery at ${battery.percent === null ? '?' : `${battery.percent}%`} is at/below minBatteryPercent=${config.minBatteryPercent}`
              : 'releasing keep-awake: DSH is idle',
        )
      }
      setHeartbeat(0)
      stopFallback()
      sleepDisabled = null
      sleepDisabledAt = 0
    }

    // Reset the hold clock only when DSH is genuinely idle, so a failing scan
    // cannot keep re-arming a cap that already fired.
    if (busyCount === 0 && !withinGrace) {
      heldSince = 0
      if (!capHit) capped = false
    }

    if (!batteryOk && activity && !warnedBattery) {
      warnedBattery = true
      warn(
        `on battery at ${battery.percent}% (<= minBatteryPercent=${config.minBatteryPercent}); `
          + 'sleep allowed so a closed lid cannot drain the machine flat',
      )
    }
    if (batteryOk) warnedBattery = false

    debug(`tick: activity=${activity} batteryOk=${batteryOk} hold=${shouldHold} capped=${capped}`)
    writeStatus(now, busyCount)
    maybeRefreshBattery(now)
    refreshHelperIfDue(now)
  }

  let helperCheckedAt = 0
  /** Re-read the daemon state at load and then every 60 s. */
  function refreshHelperIfDue(now) {
    if (now - helperCheckedAt < 60_000) return
    helperCheckedAt = now
    refreshHelper()
  }

  // #endregion

  // #region state route (Web UI indicator)

  /** The snapshot the coffee indicator polls; cheap and side-effect free. */
  function stateSnapshot() {
    return {
      ok: true,
      version: PLUGIN_VERSION,
      supported: unsupportedReason === null,
      enabled: unsupportedReason === null,
      reason: unsupportedReason,
      active: engaged,
      mode: helperLoaded ? 'lid-closed' : 'idle-sleep-only',
      helperLoaded,
      helperVersion,
      routeRegistered: routeState.registered,
      sleepDisabled,
      verifiedAt: sleepDisabledAt === 0 ? null : new Date(sleepDisabledAt).toISOString(),
      busy: {
        agents: busyTurns.size,
        compactions: compactionSessions.size,
        jobs: runningJobs.size,
        total: busyTurns.size + compactionSessions.size + runningJobs.size,
      },
      updatedAt: new Date().toISOString(),
    }
  }

  /** Serve the indicator's state as a Fetch Response. */
  function handleStateRequest() {
    uiPolls += 1
    uiLastPollAt = Date.now()
    return Promise.resolve(new Response(JSON.stringify(stateSnapshot()), {
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      },
    }))
  }

  /**
   * Register the indicator's exact Fetch route on `connection.fetch`, the
   * registry the Desktop shell dispatches page fetches through (the shipped
   * `/api/present.host` route uses it too). A raw `webServer` route exists on
   * the loopback HTTP listener but is not reachable from the Electron page, so
   * the indicator would poll a 404 while the Host half looks healthy.
   *
   * The carrier has already authenticated the request; this route only carries
   * non-sensitive state.
   */
  function registerStateRoute() {
    const install = (scope) => {
      try {
        scope.effect(() => scope.connection.fetch.register({
          path: STATE_ROUTE_PATH,
          methods: ['GET'],
          requestBody: 'buffered',
          fetch: handleStateRequest,
        }), 'lid-keep-awake: state route')
        routeState = { registered: true, error: null, transport: 'connection.fetch' }
        info(`state route registered at ${STATE_ROUTE_PATH}`)
      } catch (error) {
        routeState = { registered: false, error: String(error), transport: 'connection.fetch' }
        warn(`state route registration failed: ${String(error)}`)
      }
    }

    // Wait for the carrier service instead of sampling it once: profile-root
    // rows may activate before `connection` is ready.
    if (typeof ctx.inject === 'function') {
      ctx.inject(['connection'], install)
      return
    }
    const connection = ctx.get('connection')
    if (typeof connection?.fetch?.register !== 'function') {
      routeState = { registered: false, error: 'connection.fetch unavailable', transport: null }
      info('connection.fetch unavailable; the UI coffee indicator stays hidden')
      return
    }
    install({ effect: ctx.effect, connection })
  }

  // #endregion

  // #region wiring

  /** Coalesce bursts of events into one evaluation in ~120 ms. */
  function scheduleTick() {
    if (disposed || soonTimer !== undefined) return
    soonTimer = setTimeout(() => {
      soonTimer = undefined
      tick()
    }, 120)
    soonTimer.unref?.()
  }

  // Lifecycle signals from the session log: these are the authoritative
  // start/end of an agent turn and of a manual compaction bracket.
  ctx.on('session/event', (session, event) => {
    const id = String(session?.id ?? '')
    if (id === '') return
    switch (event?.type) {
      case 'turn/start':
        busyTurns.add(id)
        break
      case 'turn/end':
        busyTurns.delete(id)
        break
      case 'compaction/start':
        compactionSessions.add(id)
        break
      case 'compaction/end':
        compactionSessions.delete(id)
        break
      default:
        return
    }
    scheduleTick()
  })

  // A disposed agent must never leave its id pinned in the busy set.
  ctx.on('agent/disposed', ({ agent }) => {
    const id = String(agent?.id ?? '')
    if (id !== '') {
      busyTurns.delete(id)
      compactionSessions.delete(id)
    }
    rescan()
    scheduleTick()
  })

  // Subagents are covered by their own session turns, but their lifecycle
  // events also bridge the short gaps between delegated runs and make the UI
  // feel immediate. DSH 0.3.0-rc.3 removed the workflow tool and its
  // `workflow/*` events, so only the subagent pair remains; the agents a
  // workflow used to start are counted through their own turns.
  const bumpAndRescan = () => {
    lastActivityAt = Date.now()
    rescan()
    scheduleTick()
  }
  for (const event of ['subagent/start', 'subagent/end']) {
    ctx.on(event, bumpAndRescan)
  }

  // Background jobs: `jobs.list` is the authority for the current set, and the
  // job event feed tells us when that set may have changed. `output` and
  // `progress` only advance a running job's ring or line; they are not roster
  // changes. DSH 0.4.x foreground commands emit both while still attached, and
  // attached commits stay out of the background roster. `detached` and the
  // other lifecycle events (`registered`, `stopping`, `settled`, `removed`) do
  // refresh the authoritative scan.
  ctx.effect(() => {
    const jobs = ctx.get('jobs')
    if (typeof jobs?.events?.subscribe !== 'function') return
    return jobs.events.subscribe({ owners: 'all' }, (event) => {
      if (event?.type === 'output' || event?.type === 'progress') return
      if (event?.job?.attached === true) return
      rescan()
      scheduleTick()
    })
  }, 'lid-keep-awake: job events')

  // Fast loop: refresh the heartbeat and re-evaluate.
  ctx.effect(() => {
    const timer = setInterval(tick, TICK_MS)
    timer.unref?.()
    return () => clearInterval(timer)
  }, 'lid-keep-awake: tick')

  // Slow loop: authority re-scan for anything the event feed missed.
  ctx.effect(() => {
    const timer = setInterval(() => {
      rescan()
      scheduleTick()
    }, Math.max(5, config.reconcileSeconds) * 1000)
    timer.unref?.()
    return () => clearInterval(timer)
  }, 'lid-keep-awake: reconcile')

  // Unloading the plugin (or shutting the Host down) must hand sleep back and
  // never leave a caffeinate child behind. The daemon is still the backstop:
  // the heartbeat TTL covers a SIGKILL that skips this cleanup entirely.
  ctx.effect(() => () => {
    disposed = true
    setHeartbeat(0)
    stopFallback()
  }, 'lid-keep-awake: release on dispose')

  // Initial state: there may already be running work at load time (this is
  // exactly the case when the plugin is installed mid-session), so scan before
  // the first tick.
  rescan()
  scanCompactionBrackets()
  refreshHelper()
  maybeRefreshBattery(0)
  registerStateRoute()
  tick()

  info(
    `v${PLUGIN_VERSION} started; ` +
      (helperLoaded
        ? 'root watchdog is loaded and will enforce lid-closed keep-awake'
        : 'WITHOUT the root watchdog; only idle sleep can be prevented until setup runs'),
  )

  // #endregion
}
