/**
 * Release-integrity test for the package manifest and its display resources.
 *
 * These are the things a plugin page reads before the plugin ever activates:
 * the title and description in each locale, the detail document and its one
 * image, and the icon. A broken path here does not fail activation — it just
 * renders a blank or wrong page — so this test checks the files instead.
 *
 * Run with: node test/manifest.test.mjs
 */

import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (path) => readFileSync(join(packageDir, path), 'utf8')
const exists = (path) => {
  try {
    return statSync(join(packageDir, path)).isFile()
  } catch {
    return false
  }
}

const pkg = JSON.parse(read('package.json'))

// ── manifest basics ────────────────────────────────────────────────────────
assert.equal(pkg.name, '@local/dsh-lid-keep-awake')
assert.match(pkg.version, /^\d+\.\d+\.\d+$/, 'version must be plain semver')
assert.equal(pkg.private, true)
assert.equal(pkg.type, 'module')
assert.equal(pkg.license, 'MIT')
assert.ok(Array.isArray(pkg.keywords) && pkg.keywords.includes('dsh-plugin'), 'keywords must identify a DSH plugin')
assert.ok(pkg.repository?.url?.includes('github.com'), 'repository must point at GitHub')
assert.ok(pkg.engines?.dsh, 'engines.dsh must bound the supported Harness releases')
assert.ok(pkg.engines?.node, 'engines.node must bound the supported Node releases')

// The bundle patch row and every runtime file must be reachable.
assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml')
assert.equal(pkg.dsh?.client?.platform, 'web')
assert.ok(exists('index.js'), 'host half missing')
assert.ok(exists('client.js'), 'client half missing')
assert.ok(exists('cordis.patch.yml'), 'bundle patch missing')
for (const file of ['helper/install.sh', 'helper/uninstall.sh', 'helper/watchdog.sh', 'scripts/setup.mjs']) {
  assert.ok(exists(file), `${file} missing: the plugin cannot be installed without it`)
}

// ── version consistency ────────────────────────────────────────────────────
const hostSource = read('index.js')
const embedded = /const PLUGIN_VERSION = '([^']+)'/.exec(hostSource)
assert.ok(embedded, 'index.js must declare PLUGIN_VERSION')
assert.equal(embedded[1], pkg.version, 'PLUGIN_VERSION must match package.json')

// ── plugin-page display metadata ───────────────────────────────────────────
assert.ok(pkg.meta?.title, 'package.json needs a fallback title')
assert.ok(pkg.meta?.description, 'package.json needs a fallback description')

for (const [locale, file] of [['zh', 'locale/zh.json'], ['en', 'locale/en.json']]) {
  const dict = JSON.parse(read(file))
  assert.ok(dict.meta?.title, `${locale}: meta.title missing`)
  assert.ok(dict.meta?.description, `${locale}: meta.description missing`)
  assert.ok(dict.meta.description.length >= 80, `${locale}: description is too thin for the plugin page`)
  assert.ok(dict.meta?.detail, `${locale}: meta.detail missing`)

  const detailPath = dict.meta.detail
  assert.ok(detailPath.startsWith('docs/') && detailPath.endsWith('.md'), `${locale}: meta.detail must live under docs/`)
  assert.ok(exists(detailPath), `${locale}: ${detailPath} declared but missing`)

  const detail = read(detailPath).trim()
  const lines = detail.split('\n').filter((line) => line.trim() !== '')
  assert.equal(lines.length, 1, `${locale}: a detail document must hold exactly one line`)
  const image = /^!\[[^\]]+\]\(([^)]+)\)$/.exec(lines[0])
  assert.ok(image, `${locale}: the detail line must be one Markdown image with alt text`)
  assert.ok(!/^[a-z]+:\/\//i.test(image[1]), `${locale}: the detail image must be relative`)
  assert.ok(exists(join(dirname(detailPath), image[1])), `${locale}: detail image ${image[1]} missing`)
}

// The icon is served from `./icon`; it must exist and stay inside the limit.
assert.ok(pkg.exports['./icon'], 'export ./icon is required for the plugin page icon')
const iconPath = pkg.exports['./icon'].replace(/^\.\//, '')
assert.ok(exists(iconPath), `${iconPath} missing`)
assert.ok(statSync(join(packageDir, iconPath)).size <= 256 * 1024, 'icon exceeds the 256 KiB limit')
assert.match(read(iconPath), /^<svg[\s>]/, 'icon.svg must be an SVG document')

// ── packaged files ─────────────────────────────────────────────────────────
for (const required of ['index.js', 'client.js', 'cordis.patch.yml', 'icon.svg', 'README.md', 'LICENSE']) {
  assert.ok(pkg.files.includes(required), `files[] must ship ${required}`)
}

console.log('manifest test: ok')
