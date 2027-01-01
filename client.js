/**
 * Client half of `@local/dsh-lid-keep-awake`: the coffee indicator.
 *
 * The Host half owns the truth (is a lid-closed keep-awake actually being
 * held?) and serves it on a read-only loopback route. This module polls that
 * route and shows one small pill below the composer:
 *
 *   ☕ 合盖保活中 · 2     ← safe to close the lid, work is running
 *   ☕ 合盖保活未生效      ← the root watchdog is missing; closing still sleeps
 *   (nothing)            ← no work and no grace period; normal lid sleep
 *
 * It renders nothing unless the Host says the hold is active, so the absence
 * of the icon is itself the "safe to close and let it sleep" signal.
 *
 * No DOM is written outside React; the poll timer lives in the component's
 * effect and is cleared on unmount (the slot can collapse and remount when the
 * conversation surface changes).
 */

window.__ModuleLoader__.load({
  id: '@local/dsh-lid-keep-awake',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const SLOT = 'conversation.composer.dock'
    const ENDPOINT = 'api/lid-keep-awake.state'
    const LOCALE_NS = 'lid-keep-awake'
    const POLL_MS = 2000

    /** Bilingual copy; the shared locale service picks the active one. */
    const DICTIONARIES = {
      zh: {
        held: '合盖保活中',
        takingOver: '正在接管',
        degraded: '合盖保活未生效',
        tasks: '个任务',
        heldTitle: '已实测系统禁止合盖休眠，现在合盖不会中断正在跑的任务，也不会因空闲空耗电量',
        heldIdleTitle: '刚有任务结束，宽限期内合盖仍然安全',
        takingOverTitle: '守护进程正在接管合盖休眠拦截（最多几秒），完成前先不要合盖',
        degradedTitle: 'root 守护进程未安装：合盖仍会让机器休眠。运行 node scripts/setup.mjs 后生效',
      },
      en: {
        held: 'Lid keep-awake on',
        takingOver: 'Taking over',
        degraded: 'Lid keep-awake unavailable',
        tasks: 'tasks',
        heldTitle: 'Verified: lid-close sleep is disabled, so closing the lid will not interrupt the running work',
        heldIdleTitle: 'A task just finished; closing the lid is still safe during the grace period',
        takingOverTitle: 'The daemon is taking over lid-close sleep (a few seconds); do not close the lid yet',
        degradedTitle: 'Root watchdog missing: the Mac still sleeps with the lid closed. Run node scripts/setup.mjs.',
      },
    }

    /** The static fallback when the locale service is unavailable. */
    function fallbackTranslate(key) {
      const dict = (navigator.language ?? '').toLowerCase().startsWith('zh')
        ? DICTIONARIES.zh
        : DICTIONARIES.en
      return dict[key] ?? key
    }

    /**
     * Resolve the shared translator once, or fall back to a local table. The
     * plugin injects `locale`, so the service is active before apply and its
     * async initialization cannot race the badge; the fallback stays for a
     * composition that calls this factory directly.
     */
    function translateFor(ctx) {
      const locale = typeof ctx.get === 'function' ? ctx.get('locale') : undefined
      if (locale === undefined || typeof locale.register !== 'function') return fallbackTranslate
      if (typeof ctx.effect === 'function') {
        ctx.effect(() => locale.register(LOCALE_NS, DICTIONARIES), 'lid-keep-awake: dictionaries')
      } else {
        locale.register(LOCALE_NS, DICTIONARIES)
      }
      return typeof locale.bind === 'function' ? locale.bind(LOCALE_NS) : fallbackTranslate
    }

    /** The coffee cup; `currentColor` keeps it themed. */
    function CoffeeIcon({ color }) {
      return h(
        'svg',
        {
          viewBox: '0 0 16 16',
          width: 14,
          height: 14,
          'aria-hidden': true,
          style: { display: 'block', flex: '0 0 auto', color },
        },
        h('path', {
          d: 'M3 6.2h8v3.9a2.9 2.9 0 0 1-2.9 2.9H5.9A2.9 2.9 0 0 1 3 10.1Z',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.4,
          strokeLinejoin: 'round',
        }),
        h('path', {
          d: 'M11 7.1h.7a1.7 1.7 0 0 1 0 3.4H11',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.4,
          strokeLinecap: 'round',
        }),
        h('path', {
          d: 'M2.4 14.2h11.2',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.4,
          strokeLinecap: 'round',
        }),
        h('path', {
          d: 'M5.4 5c-.55-.45.55-.9 0-1.7M8.6 5c.55-.45-.55-.9 0-1.7',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.2,
          strokeLinecap: 'round',
        }),
      )
    }

    /**
     * Poll the Host route. Returns `null` when the route is unreachable, which
     * hides the indicator: a stale "safe" badge would be worse than none.
     *
     * The timer stops while the page is hidden and resumes with an immediate
     * read on return, so a background tab does not keep asking the Host (and
     * does not keep the laptop busy for a badge nobody can see). A hung request
     * is abandoned after five seconds instead of blocking the loop forever.
     */
    function useKeepAwakeState() {
      const [state, setState] = React.useState(null)
      React.useEffect(() => {
        let stopped = false
        let inFlight = false
        let timer

        async function poll() {
          if (inFlight || (typeof document !== 'undefined' && document.hidden)) return
          inFlight = true
          const controller = typeof AbortController === 'function' ? new AbortController() : null
          const deadline = controller === null ? null : setTimeout(() => controller.abort(), 5000)
          try {
            const response = await fetch(ENDPOINT, {
              method: 'GET',
              cache: 'no-store',
              credentials: 'same-origin',
              signal: controller === null ? undefined : controller.signal,
            })
            if (!response.ok) throw new Error(`HTTP ${response.status}`)
            const payload = await response.json()
            if (!stopped) setState(payload !== null && payload.ok === true ? payload : null)
          } catch {
            if (!stopped) setState(null)
          } finally {
            if (deadline !== null) clearTimeout(deadline)
            inFlight = false
          }
        }

        function start() {
          if (timer !== undefined) return
          timer = setInterval(poll, POLL_MS)
          poll()
        }
        function stop() {
          if (timer === undefined) return
          clearInterval(timer)
          timer = undefined
        }
        function onVisibilityChange() {
          if (document.hidden) stop()
          else start()
        }

        start()
        document.addEventListener('visibilitychange', onVisibilityChange)
        return () => {
          stopped = true
          stop()
          document.removeEventListener('visibilitychange', onVisibilityChange)
        }
      }, [])
      return state
    }

    /** The pill itself. Hidden whenever the Host is not holding the machine. */
    function createIndicator(t) {
      function LidKeepAwakeIndicator() {
        const state = useKeepAwakeState()
        if (state === null || state.active !== true) return null

        const degraded = state.helperLoaded !== true
        const verified = degraded !== true && state.sleepDisabled === true
        const total = Number.isInteger(state.busy?.total) ? state.busy.total : 0
        const hasWork = total > 0
        const label = degraded ? t('degraded') : verified ? t('held') : t('takingOver')
        const title = degraded
          ? t('degradedTitle')
          : verified
            ? hasWork
              ? `${t('heldTitle')} · ${total} ${t('tasks')}`
              : t('heldIdleTitle')
            : t('takingOverTitle')
        const color = degraded
          ? 'var(--dsw-alias-state-warn-primary)'
          : verified
            ? 'var(--dsw-alias-state-success-primary)'
            : 'var(--dsw-alias-label-secondary)'
        const text = label

        return h(
          'div',
          {
            role: 'status',
            'aria-live': 'polite',
            'aria-label': title,
            title,
            'data-dsh-lid-keep-awake': degraded ? 'degraded' : verified ? 'active' : 'taking-over',
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              alignSelf: 'center',
              margin: '2px 6px',
              padding: '3px 10px',
              border: '1px solid var(--dsw-alias-border-l1)',
              borderRadius: 999,
              background: 'var(--dsw-alias-bg-layer-1)',
              color: degraded
                ? 'var(--dsw-alias-state-warn-primary)'
                : 'var(--dsw-alias-label-secondary)',
              fontSize: 12,
              lineHeight: '18px',
              userSelect: 'none',
              whiteSpace: 'nowrap',
            },
          },
          h(CoffeeIcon, { color }),
          h('span', null, text),
        )
      }
      return LidKeepAwakeIndicator
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const t = translateFor(ctx)
        const Indicator = createIndicator(t)
        ctx.slots.inject(SLOT, () => ctx.slots.register({
          name: SLOT,
          id: 'lid-keep-awake',
          order: 10,
        }, Indicator))
      },
    }
  },
})
