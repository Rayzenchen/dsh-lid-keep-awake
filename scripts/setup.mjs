#!/usr/bin/env node
/**
 * One-time privileged setup for `@local/dsh-lid-keep-awake`.
 *
 * `pmset -a disablesleep` is root-only, so the plugin cannot toggle it from the
 * DSH Host process (a normal user process). This script installs a tiny root
 * LaunchDaemon that polls the plugin's heartbeat file; after that, every toggle
 * happens unprivileged and no further password is needed.
 *
 * Usage:
 *   node scripts/setup.mjs              # install / update the helper (one admin prompt)
 *   node scripts/setup.mjs --status     # inspect plugin + helper without changing anything
 *   node scripts/setup.mjs --uninstall  # remove the helper and restore normal lid sleep
 *   node scripts/setup.mjs --version    # print this package's version
 *
 * The macOS administrator dialog is issued by osascript itself, not by DSH.
 */

import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const packageDir = resolve(here, '..')
const helperDir = join(packageDir, 'helper')
const stateDir = join(homedir(), '.dsh', 'lid-keep-awake')
const heartbeatPath = join(stateDir, 'heartbeat')
const statusPath = join(stateDir, 'status.json')
const label = 'ai.deepseek.dsh-lid-keepawake'
const plist = `/Library/LaunchDaemons/${label}.plist`
const helperVersionPath = '/usr/local/libexec/dsh-lid-keepawake/VERSION'
const packageVersion = readPackageVersion()

const args = new Set(process.argv.slice(2))
const uninstall = args.has('--uninstall')
const status = args.has('--status')

if (args.has('--version') || args.has('-v')) {
  console.log(packageVersion)
  process.exit(0)
}
if (args.has('--help') || args.has('-h')) {
  console.log('usage: node scripts/setup.mjs [--status | --uninstall | --version]')
  process.exit(0)
}
if (process.platform !== 'darwin') {
  console.error('This plugin only supports macOS.')
  process.exit(1)
}

/** The package's own version, from its manifest. */
function readPackageVersion() {
  try {
    return JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')).version ?? 'unknown'
  } catch {
    return 'unknown'
  }
}

/** Run an unprivileged read command, returning its combined output. */
function read(command, argv = []) {
  const result = spawnSync(command, argv, { encoding: 'utf8' })
  return (result.stdout ?? '') + (result.stderr ?? '')
}

/** Read a small text file, or `undefined` when it is missing or unreadable. */
function tryRead(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

/** One line describing the heartbeat deadline. */
function describeHeartbeat() {
  const raw = tryRead(heartbeatPath)?.trim()
  if (raw === undefined) return 'not written yet'
  if (raw === '0' || raw === '') return '0 (idle — normal lid sleep)'
  const seconds = Number(raw)
  if (!Number.isInteger(seconds)) return `${raw} (unrecognized)`
  const now = Math.floor(Date.now() / 1000)
  const when = new Date(seconds * 1000).toISOString().replace('T', ' ').slice(0, 19)
  return `${raw} (until ${when}Z, ${seconds > now ? 'fresh' : 'EXPIRED'})`
}

/** A short summary of the Host half's status file. */
function describeStatus() {
  const text = tryRead(statusPath)
  if (text === undefined) return 'not written yet'
  try {
    const s = JSON.parse(text)
    const busy = s.busy ?? {}
    return `active=${s.active} mode=${s.mode} busy=${busy.agents ?? 0}/${busy.compactions ?? 0}/${busy.jobs ?? 0}`
      + ` route=${s.ui?.route?.registered === true ? 'registered' : 'NOT registered'}`
      + ` polls=${s.ui?.polls ?? 0}`
  } catch {
    return 'unreadable (is the Host still writing it?)'
  }
}

if (status) {
  const installed = existsSync(plist)
  const helperVersion = tryRead(helperVersionPath)?.trim()
  // `launchctl print` exits 0 for a loaded job; between its 5 s runs the job
  // is loaded but not running, which is the normal steady state.
  const loaded = spawnSync('/bin/launchctl', ['print', `system/${label}`], { stdio: 'ignore' }).status === 0
  const sleepDisabled = /^\s*SleepDisabled\s+1\s*$/m.test(read('/usr/bin/pmset', ['-g']))

  console.log(`plugin:       ${packageVersion}`)
  console.log(`helper:       ${installed ? 'installed' : 'NOT INSTALLED'}${helperVersion === undefined
    ? installed ? ' (version needs sudo)' : ''
    : ` (v${helperVersion})`}`)
  console.log(`daemon:       ${loaded ? 'loaded' : 'not loaded'}`)
  console.log(`SleepDisabled: ${sleepDisabled ? '1 (lid-close sleep disabled)' : '0 (normal sleep)'}`)
  console.log(`heartbeat:    ${describeHeartbeat()}`)
  console.log(`state:        ${describeStatus()}`)

  if (!installed) {
    console.log('\n→ run `node scripts/setup.mjs` once to enable lid-closed keep-awake.')
  } else if (helperVersion !== undefined && helperVersion !== packageVersion) {
    console.log(`\n→ helper v${helperVersion} predates plugin v${packageVersion}; re-run \`node scripts/setup.mjs\`.`)
  }
  process.exit(0)
}

const script = join(helperDir, uninstall ? 'uninstall.sh' : 'install.sh')
if (!existsSync(script)) {
  console.error(`helper script not found: ${script}`)
  process.exit(1)
}

// The admin shell launched by osascript runs as root but WITHOUT Full Disk
// Access, so it cannot read a script inside ~/Documents (TCC blocks even root
// there: "Operation not permitted"). Stage a copy in /tmp, which root can read,
// and let the installer's own `dirname $0` resolve the bundled watchdog
// template from that staging directory.
const staging = mkdtempSync(join(tmpdir(), 'dsh-lid-keep-awake-setup-'))
const stagedScript = join(staging, uninstall ? 'uninstall.sh' : 'install.sh')
copyFileSync(script, stagedScript)
if (!uninstall) copyFileSync(join(helperDir, 'watchdog.sh'), join(staging, 'watchdog.sh'))
chmodSync(stagedScript, 0o755)
if (!uninstall) chmodSync(join(staging, 'watchdog.sh'), 0o644)

const scriptWord = `quoted form of ${JSON.stringify(stagedScript)}`
const heartbeatWord = `quoted form of ${JSON.stringify(heartbeatPath)}`
const versionWord = `quoted form of ${JSON.stringify(packageVersion)}`
const shellLine = uninstall
  ? `do shell script "/bin/bash " & ${scriptWord} with administrator privileges`
  : `do shell script "/bin/bash " & ${scriptWord} & " " & ${heartbeatWord} & " " & ${versionWord} with administrator privileges`
const appleScript = `${shellLine}\nreturn "ok"`

console.log(uninstall ? 'Removing the root keep-awake watchdog…' : 'Installing the root keep-awake watchdog…')
console.log('macOS will ask for your administrator password once (this is the system dialog, not DSH).')

let result
try {
  result = execFileSync('/usr/bin/osascript', ['-e', appleScript], { encoding: 'utf8', timeout: 180_000 })
} catch (error) {
  const message = typeof error?.stderr === 'string' ? error.stderr.trim() : String(error)
  console.error(`Setup failed: ${message}`)
  console.error('If you cancelled the password dialog, run the same command again when ready.')
  process.exit(1)
} finally {
  rmSync(staging, { recursive: true, force: true })
}

process.stdout.write(result)
const verb = uninstall ? 'uninstalled' : 'installed'
console.log(`\nDone: ${verb} ${label}.`)
if (!uninstall) {
  console.log(`Heartbeat file: ${heartbeatPath}`)
  console.log('Verify with: node scripts/setup.mjs --status')
  console.log('Uninstall with: node scripts/setup.mjs --uninstall')
}
