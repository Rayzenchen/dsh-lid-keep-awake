# Lid-closed keep-awake (`@local/dsh-lid-keep-awake`)

English | [中文](README.md)

**While any DSH work is running, the Mac keeps running with the lid closed and the network stays up. Once everything is idle, the normal lid-close sleep comes back.**

A coffee badge below the composer tells you whether closing the lid is safe:

![The lid keep-awake badge](docs/preview.svg)

| Badge | Meaning | What to do |
|---|---|---|
| ☕ **Lid keep-awake on** (green) | Lid-close sleep is verifiably disabled | Close the lid and walk away |
| ☕ **Taking over** (grey) | The watchdog has not switched it on yet (a few seconds) | Wait a moment |
| ☕ **Lid keep-awake unavailable** (orange) | The plugin runs, but the root watchdog is missing | Run `node scripts/setup.mjs` once |
| Hidden | No work and no grace period left | Closing the lid sleeps normally |

---

## What it watches

Any of these counts as “busy”:

- a session turn (main session, subagents, Agent Teams members);
- background jobs (`run_in_background` commands, background subagents);
- a manual `/compact`, which runs in the `maintenance` phase and has no ordinary turn, so its bracket events are tracked separately.

While busy it holds “run with the lid closed”; 30 seconds after the last activity it restores the default behaviour.

**Finishing while the lid is already shut does not drain the battery**: on release, if the lid is closed and the keyboard/trackpad has been idle for at least two minutes, the watchdog runs `pmset sleepnow`. Merely restoring “sleep is allowed” is not enough — the clamshell event already happened, and other apps’ power assertions (music players, Electron apps, audio daemons) can otherwise keep the machine awake all night.

---

## Why it needs a one-time privileged helper

A `caffeinate` power assertion only blocks *idle* sleep; closing the lid is a separate sleep trigger. The only supported switch for “keep running with the lid closed” is `pmset -a disablesleep 1`, which is **root-only**.

So the plugin is split in two:

- the DSH Host plugin (a normal user process) detects work and refreshes a heartbeat file: `~/.dsh/lid-keep-awake/heartbeat`, holding an epoch second;
- a tiny root LaunchDaemon polls that file every 5 seconds, holds `disablesleep 1` while the deadline is in the future, and restores `0` when it lapses — plus `pmset sleepnow` when the lid is closed and the user is away.

This gives crash safety (a killed DSH releases sleep within 45 + 5 seconds), respects a user who already had `disablesleep 1` (the daemon only undoes what it set, tracked by a marker file), and degrades honestly: without the helper it falls back to `caffeinate -i` and the badge turns orange.

### Files

| Path | Purpose |
|---|---|
| `~/.dsh/lid-keep-awake/heartbeat` | Deadline (epoch seconds) the watchdog honours |
| `~/.dsh/lid-keep-awake/status.json` | Live state for troubleshooting |
| `/Library/LaunchDaemons/ai.deepseek.dsh-lid-keepawake.plist` | LaunchDaemon definition |
| `/usr/local/libexec/dsh-lid-keepawake/watchdog.sh` | Watchdog script |
| `/usr/local/libexec/dsh-lid-keepawake/VERSION` | Installed watchdog version |
| `/Library/Application Support/dsh-lid-keepawake/` | Marker and watchdog log (read with `sudo`) |

---

## Install

**Requires** macOS (`pmset` is macOS-only), DeepSeek Harness `0.4.1-alpha.1` or newer in the 0.4.x line (declared as `engines.dsh` `^0.4.1-alpha.1`), and Node.js 22+. The plugin is plain JavaScript with no build step, so installing from git needs no `allowBuilds` permission.

Re-checked and adapted against the installed 0.4.1-alpha.1 source: foreground shell commands are registered as attached jobs covered by their owning Agent turn, so they no longer count as background jobs until detached; the job listener ignores high-frequency `output`/`progress` events and re-scans on `registered`/`detached`/`stopping`/`settled`/`removed`. Removed workflow event listeners for events that no longer exist since 0.3; the Client now waits for the locale service before registering copy and rendering the badge.

From GitHub (`v1.0.3` is a tag; omit it to track `main`):

```sh
dsh plugin --profile <profile> add github:Rayzenchen/dsh-lid-keep-awake#v1.0.3
```

From a local checkout:

```sh
dsh plugin --profile <profile> add /path/to/dsh-lid-keep-awake
```

In the Desktop app you can also install the same spec through `plugin_manager`’s `install_bundle`. Reload the page afterwards.

### One-time setup

The plugin cannot flip a root-only switch, so run the installer once from the package directory:

```sh
node scripts/setup.mjs
```

macOS asks for your administrator password **once** (the system dialog, not a DSH approval); no later toggle needs it.

```sh
node scripts/setup.mjs --status      # plugin/helper versions, SleepDisabled, heartbeat, activity
node scripts/setup.mjs --uninstall   # remove the watchdog and restore normal sleep
node scripts/setup.mjs --version     # print the plugin version
```

After upgrading the plugin, re-run `setup.mjs` only if `--status` reports that the watchdog version lags behind.

---

## Configuration

Override the `dsh-lid-keep-awake` row in the profile’s `cordis.patch.yml`:

```yaml
- id: dsh-lid-keep-awake
  name: '@local/dsh-lid-keep-awake'
  config:
    enabled: true            # master switch
    graceSeconds: 30         # stay awake this long after the last activity
    minBatteryPercent: 10    # on battery, give sleep back at/below this level (0 disables)
    maxHoldHours: 12         # continuous-hold ceiling (0 disables)
    reconcileSeconds: 30     # safety re-scan interval
    debug: false             # log every evaluation
```

Unknown keys and wrong types fail at load instead of being silently ignored.

---

## Troubleshooting

`node scripts/setup.mjs --status` prints the plugin version, watchdog version and state, the real `SleepDisabled` flag, the heartbeat and the current activity. In `~/.dsh/lid-keep-awake/status.json`, `observed.sleepDisabled` is the value the green badge trusts, and `ui.route.registered` / `ui.polls` prove the badge’s data channel is alive.

| Symptom | Look at | Likely cause |
|---|---|---|
| No badge, but the lid really does not sleep | `ui.polls`, `ui.route.registered` | The badge’s Fetch channel broke (e.g. after a DSH upgrade); the keep-awake itself is fine |
| Orange badge | `helper.plist`, `helper.loaded` | The root watchdog is missing or was removed by an OS update |
| Badge stuck grey | `observed.sleepDisabled` | The watchdog is not running |
| Still awake after work ended | `scan.agents` | Another session/job is still running, or you were using the keyboard at release time |

## Uninstall

```sh
node scripts/setup.mjs --uninstall
dsh plugin --profile <profile> remove @local/dsh-lid-keep-awake
```

## Safety and limits

- Do not run it inside a closed bag: the machine still dissipates heat with the lid shut. Use a desk or a ventilated spot.
- On battery at or below `minBatteryPercent` (default 10%) it gives sleep back instead of draining the machine.
- A 45-second heartbeat TTL plus a 5-second poll means DSH crashing cannot pin the machine awake.
- `maxHoldHours` (default 12) caps one continuous hold.
- Only DSH’s own work counts; a dev server started in a terminal does not.
- The screen stays dark with the lid closed; the network stays associated because the system does not sleep.

## Development

```sh
node test/mock.test.mjs        # host logic: activity, stale turns, heartbeat contract
node test/client.test.mjs      # client contract: module loader, locale, composer dock slot, theme variables
sh test/watchdog.test.sh       # watchdog logic: release, forced sleep, lid-open no-sleep
node test/manifest.test.mjs    # release integrity: manifest, versions, plugin-page metadata
```

## License

MIT. See [LICENSE](LICENSE).
