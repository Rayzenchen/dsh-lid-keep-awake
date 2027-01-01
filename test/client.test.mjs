/**
 * Offline contract test for the lid-keep-awake Client half.
 *
 * No browser or DSH page is involved. The test installs the Web module
 * loader's registration sink, imports the real `client.js`, materializes its
 * factory with a tiny React test double, and drives the plugin against fake
 * `slots` and `locale` services. It asserts the surfaces the 0.4.1 Client
 * still provides:
 *
 *  - registration through `window.__ModuleLoader__.load` with the package id,
 *    and React from the browser module table (`require('react')`);
 *  - a plugin that declares both `slots` and `locale`, registers its
 *    dictionaries, and adds one entry to `conversation.composer.dock`;
 *  - the active / taking-over / degraded badge states and the five theme
 *    variables used by the styles.
 *
 * Run with: node test/client.test.mjs
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const clientSource = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

let registration
globalThis.window = {
  __ModuleLoader__: {
    load(entry) {
      registration = entry
    },
  },
}
await import('../client.js')

assert.ok(registration, 'client.js must register through window.__ModuleLoader__.load')
assert.equal(registration.id, '@local/dsh-lid-keep-awake')
assert.equal(typeof registration.factory, 'function')

const required = []
const React = {
  __state: null,
  createElement(type, props, ...children) {
    return { type, props: props ?? {}, children }
  },
  useState(initial) {
    return [React.__state === undefined ? initial : React.__state, () => {}]
  },
  useEffect() {
    // The poll loop needs a DOM and timers; this contract test renders states
    // directly through the hook's returned snapshot instead.
  },
}
const plugin = registration.factory((specifier) => {
  required.push(specifier)
  if (specifier === 'react') return React
  throw new Error(`unexpected client require: ${specifier}`)
})
assert.deepEqual(required, ['react'], 'React must come from the browser module table')
assert.deepEqual(plugin.inject, ['slots', 'locale'], 'the Client waits for slots and the async locale service')

const locales = []
const registrations = []
const effectLabels = []
const translations = {
  held: '合盖保活中',
  takingOver: '正在接管',
  degraded: '合盖保活未生效',
  tasks: '个任务',
  heldTitle: '已实测系统禁止合盖休眠，现在合盖不会中断正在跑的任务，也不会因空闲空耗电量',
  heldIdleTitle: '刚有任务结束，宽限期内合盖仍然安全',
  takingOverTitle: '守护进程正在接管合盖休眠拦截（最多几秒），完成前先不要合盖',
  degradedTitle: 'root 守护进程未安装：合盖仍会让机器休眠。运行 node scripts/setup.mjs 后生效',
}
const locale = {
  register(ns, dicts) {
    locales.push({ ns, dicts })
    return () => {}
  },
  bind(ns) {
    assert.equal(ns, 'lid-keep-awake')
    return (key) => translations[key] ?? key
  },
}
const ctx = {
  get(name) {
    return name === 'locale' ? locale : undefined
  },
  effect(callback, label) {
    effectLabels.push(label)
    const disposer = callback()
    return typeof disposer === 'function' ? disposer : () => {}
  },
  slots: {
    inject(name, callback) {
      assert.equal(name, 'conversation.composer.dock')
      callback()
    },
    register(options, component) {
      registrations.push({ options, component })
      return () => {}
    },
  },
}
plugin.apply(ctx)

assert.equal(locales.length, 1, 'the Client must register its dictionaries')
assert.equal(locales[0].ns, 'lid-keep-awake')
assert.ok(locales[0].dicts.zh && locales[0].dicts.en, 'both baseline locales are required')
assert.ok(effectLabels.includes('lid-keep-awake: dictionaries'), 'dictionary registration must be effect-scoped')

assert.equal(registrations.length, 1, 'the badge must register exactly one dock entry')
const { options, component } = registrations[0]
assert.equal(options.name, 'conversation.composer.dock')
assert.equal(options.id, 'lid-keep-awake')
assert.equal(options.order, 10)
assert.equal(typeof component, 'function')

const render = (state) => {
  React.__state = state
  return component({})
}
assert.equal(render(null), null, 'an unknown route state hides the badge')
assert.equal(render({ ok: true, active: false }), null, 'an idle Host hides the badge')

const active = render({ ok: true, active: true, helperLoaded: true, sleepDisabled: true, busy: { total: 2 } })
assert.equal(active.props['data-dsh-lid-keep-awake'], 'active')
assert.equal(active.props.title, `${translations.heldTitle} · 2 ${translations.tasks}`)

const idle = render({ ok: true, active: true, helperLoaded: true, sleepDisabled: true, busy: { total: 0 } })
assert.equal(idle.props.title, translations.heldIdleTitle)

const takingOver = render({ ok: true, active: true, helperLoaded: true, sleepDisabled: null, busy: { total: 1 } })
assert.equal(takingOver.props['data-dsh-lid-keep-awake'], 'taking-over')
assert.equal(takingOver.props.title, translations.takingOverTitle)

const degraded = render({ ok: true, active: true, helperLoaded: false, sleepDisabled: null, busy: { total: 1 } })
assert.equal(degraded.props['data-dsh-lid-keep-awake'], 'degraded')
assert.equal(degraded.props.title, translations.degradedTitle)

for (const token of [
  '--dsw-alias-state-warn-primary',
  '--dsw-alias-state-success-primary',
  '--dsw-alias-label-secondary',
  '--dsw-alias-border-l1',
  '--dsw-alias-bg-layer-1',
]) {
  assert.ok(clientSource.includes(token), `client.js must keep using the 0.4.1 theme variable ${token}`)
}
assert.ok(clientSource.includes("const ENDPOINT = 'api/lid-keep-awake.state'"), 'the route must stay document-relative')

console.log('client test: ok')
