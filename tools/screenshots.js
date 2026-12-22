#!/usr/bin/env node
// Generates the README screenshots from a made-up demo project, so no real
// sessions, paths or code end up in the images. No dependencies: talks to a
// headless Chrome via the DevTools protocol (Node's built-in WebSocket).
//
//   node tools/screenshots.js        → docs/screenshots/*.png
//
// Requires Google Chrome (or Chromium) and Node 22+.
'use strict'

const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')
const crypto = require('crypto')

const ROOT = path.join(__dirname, '..')
const OUT = path.join(ROOT, 'docs', 'screenshots')
const PORT = 4790
const CDP_PORT = 9333
const sleep = ms => new Promise(r => setTimeout(r, ms))

// ---------------------------------------------------------------------------
// Demo data

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'whc-demo-'))
const PROJECT = path.join(HOME, 'projects', 'pixel-todo')
const API = path.join(HOME, 'projects', 'api-server')
for (const [dir, branch] of [[PROJECT, 'feature/dark-mode'], [API, 'fix/flaky-login']]) {
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true })
  fs.writeFileSync(path.join(dir, '.git', 'HEAD'), `ref: refs/heads/${branch}\n`)
}

/** Minimal line diff (LCS) → structuredPatch hunks with 3 lines of context. */
function diff(oldText, newText) {
  const a = oldText.split('\n')
  const b = newText.split('\n')
  const n = a.length
  const m = b.length
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
  const ops = []
  let i = 0
  let j = 0
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) ops.push([' ', a[i++], j++])
    else if (j < m && (i >= n || dp[i][j + 1] >= dp[i + 1][j])) ops.push(['+', b[j++]])
    else ops.push(['-', a[i++]])
  }
  // group into hunks
  const hunks = []
  let o = 1
  let nn = 1
  let cur = null
  let lastChange = -10
  ops.forEach((op, k) => {
    const changed = op[0] !== ' '
    const near = ops.slice(k, k + 4).some(x => x[0] !== ' ') || k - lastChange <= 3
    if (near) {
      if (!cur) cur = { oldStart: o, newStart: nn, oldLines: 0, newLines: 0, lines: [] }
      cur.lines.push(op[0] + op[1])
      if (op[0] !== '+') cur.oldLines++
      if (op[0] !== '-') cur.newLines++
    } else if (cur) {
      hunks.push(cur)
      cur = null
    }
    if (changed) lastChange = k
    if (op[0] !== '+') o++
    if (op[0] !== '-') nn++
  })
  if (cur) hunks.push(cur)
  return hunks
}

class Session {
  constructor(id, cwd, title) {
    this.id = id
    this.cwd = cwd
    const dir = path.join(HOME, '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'))
    fs.mkdirSync(path.join(dir, id), { recursive: true })
    fs.writeFileSync(path.join(dir, id, 'custom-title.json'), JSON.stringify({ customTitle: title }))
    this.log = path.join(dir, id + '.jsonl')
    this.files = new Map()
  }
  line(result, ago) {
    const entry = {
      type: 'user',
      cwd: this.cwd,
      sessionId: this.id,
      timestamp: new Date(Date.now() - ago * 1000).toISOString(),
      toolUseResult: result,
    }
    fs.appendFileSync(this.log, JSON.stringify(entry) + '\n')
  }
  write(rel, content, ago = 0) {
    const filePath = path.join(this.cwd, rel)
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, content)
    this.files.set(rel, content)
    this.line({ type: 'create', filePath, content, structuredPatch: [], originalFile: null }, ago)
  }
  edit(rel, from, to, ago = 0) {
    const filePath = path.join(this.cwd, rel)
    const before = this.files.get(rel)
    const after = before.replace(from, to)
    fs.writeFileSync(filePath, after)
    this.files.set(rel, after)
    this.line({ filePath, oldString: from, newString: to, originalFile: before, structuredPatch: diff(before, after), replaceAll: false }, ago)
  }
}

const todo = new Session(crypto.randomUUID(), PROJECT, 'Add dark mode to the todo app')
const api = new Session(crypto.randomUUID(), API, 'Fix flaky login test')

const THEME_JS = `// Dark mode, because our users' eyes deserve better.
export const THEMES = ['light', 'dark']

export function getTheme() {
  return localStorage.getItem('theme') ?? 'light'
}

export function applyTheme(theme) {
  document.documentElement.dataset.theme = theme
  localStorage.setItem('theme', theme)
}
`
const APP_JS = `import { renderList } from './list.js'
import { loadTodos, saveTodos } from './storage.js'

const todos = loadTodos()

function addTodo(text) {
  todos.push({ id: Date.now(), text, done: false })
  saveTodos(todos)
  renderList(todos)
}

function toggleTodo(id) {
  const todo = todos.find(t => t.id === id)
  todo.done = !todo.done
  saveTodos(todos)
  renderList(todos)
}

document.querySelector('#new-todo').addEventListener('submit', e => {
  e.preventDefault()
  const input = e.target.elements.text
  if (input.value.trim()) addTodo(input.value.trim())
  input.value = ''
})

renderList(todos)
`
const STYLES = `:root {
  --bg: #ffffff;
  --text: #1d1d1f;
  --accent: #e0823c;
}

body {
  background: var(--bg);
  color: var(--text);
  font: 16px/1.5 system-ui, sans-serif;
}

.todo.done {
  opacity: 0.5;
  text-decoration: line-through;
}
`
const SITE_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Pixel Todo</title>
    <link rel="stylesheet" href="styles.css" />
  </head>
  <body>
    <h1>Pixel Todo</h1>
    <p>Ship faster.</p>
    <footer>Made with too much coffee.</footer>
  </body>
</html>
`
const TEST_JS = `import { describe, it, expect } from 'vitest'
import { getTheme, applyTheme } from '../src/theme.js'

describe('theme', () => {
  it('defaults to light', () => {
    expect(getTheme()).toBe('light')
  })

  it('remembers the chosen theme', () => {
    applyTheme('dark')
    expect(getTheme()).toBe('dark')
  })
})
`

function seed() {
  api.write('tests/login.test.js', `import { login } from '../src/auth.js'\n\nit('logs in', async () => {\n  await login('demo', 'hunter2')\n})\n`, 900)
  api.edit('tests/login.test.js', "it('logs in', async () => {", "it('logs in', { retry: 0, timeout: 5000 }, async () => {", 840)

  todo.write('src/app.js', APP_JS, 420)
  todo.write('src/styles.css', STYLES, 360)
  todo.write('src/theme.js', THEME_JS, 300)
  todo.write('tests/theme.test.js', TEST_JS, 240)
  todo.edit('src/styles.css', ':root {\n  --bg: #ffffff;\n  --text: #1d1d1f;\n  --accent: #e0823c;\n}\n',
    ":root {\n  --bg: #ffffff;\n  --text: #1d1d1f;\n  --accent: #e0823c;\n}\n\n:root[data-theme='dark'] {\n  --bg: #1f1f23;\n  --text: #dcdce0;\n}\n", 180)
  todo.edit('src/app.js', "import { loadTodos, saveTodos } from './storage.js'\n",
    "import { loadTodos, saveTodos } from './storage.js'\nimport { getTheme, applyTheme } from './theme.js'\n", 120)
}

/** The "live" change the screenshots catch mid-animation. */
function liveChange() {
  todo.edit('src/app.js',
    "function toggleTodo(id) {\n  const todo = todos.find(t => t.id === id)\n  todo.done = !todo.done\n  saveTodos(todos)\n  renderList(todos)\n}\n",
    "function toggleTodo(id) {\n  const todo = todos.find(t => t.id === id)\n  if (!todo) return // TODO: show a friendly error\n  todo.done = !todo.done\n  saveTodos(todos)\n  renderList(todos)\n}\n\nfunction toggleTheme() {\n  applyTheme(getTheme() === 'dark' ? 'light' : 'dark')\n}\n\ndocument.querySelector('#theme-toggle').addEventListener('click', toggleTheme)\n")
}

// ---------------------------------------------------------------------------
// Chrome via DevTools protocol

function findChrome() {
  const c = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ]
  return c.find(p => fs.existsSync(p))
}

async function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl)
  await new Promise((res, rej) => ((ws.onopen = res), (ws.onerror = rej)))
  let id = 0
  const pending = new Map()
  ws.onmessage = ev => {
    const msg = JSON.parse(ev.data)
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg)
      pending.delete(msg.id)
    }
  }
  const send = (method, params = {}) =>
    new Promise(res => {
      const n = ++id
      pending.set(n, res)
      ws.send(JSON.stringify({ id: n, method, params }))
    })
  return { send, close: () => ws.close() }
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true })
  seed()

  const server = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    env: { ...process.env, HOME, USERPROFILE: HOME, CLAUDE_CONFIG_DIR: '', WHC_NO_OPEN: '1', WHC_PORT: String(PORT), WHC_UPDATE_CHECK: '0', WHC_GIT: '0' },
    stdio: 'ignore',
  })
  const chromePath = findChrome()
  if (!chromePath) throw new Error('Chrome not found')
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'whc-chrome-'))
  const chrome = spawn(chromePath, [
    '--headless=new', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profile}`,
    '--hide-scrollbars', '--no-first-run', '--window-size=1440,900', 'about:blank',
  ], { stdio: 'ignore' })

  try {
    let target
    for (let i = 0; i < 50 && !target; i++) {
      await sleep(200)
      try {
        const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json`)).json()
        target = list.find(t => t.type === 'page')
      } catch {}
    }
    const page = await cdp(target.webSocketDebuggerUrl)
    await page.send('Page.enable')
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 860, deviceScaleFactor: 2, mobile: false })
    const url = `http://127.0.0.1:${PORT}/`
    const go = async settings => {
      await page.send('Page.navigate', { url })
      await sleep(800)
      const all = { dwell: 0, scope: 'session', autoClose: false, avatar: 'junior', ...settings }
      // settings are kept by the server (see server/prefs.js): set them there, then load the page with them
      await page.send('Runtime.evaluate', {
        expression: `fetch('/prefs', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Watch': '1' }, body: JSON.stringify({ 'whc.settings': ${JSON.stringify(JSON.stringify(all))} }) }).then(r => r.ok)`,
        awaitPromise: true,
      })
      await page.send('Page.reload')
      await sleep(2200)
      await js("typeof toggleStatus === 'function' && toggleStatus(false)")
    }
    const js = async expression => (await page.send('Runtime.evaluate', { expression, returnByValue: true })).result?.result?.value
    /** Screen rectangle of an element (for cropping), with some padding. */
    const rectOf = async (selector, pad = 0) => {
      const r = await js(`(() => { const b = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: b.x, y: b.y, width: b.width, height: b.height } })()`)
      return { x: Math.max(0, r.x - pad), y: Math.max(0, r.y - pad), width: r.width + 2 * pad, height: r.height + 2 * pad }
    }
    const shot = async (name, clip) => {
      const r = await page.send('Page.captureScreenshot', { format: 'png', ...(clip ? { clip: { ...clip, scale: 1 } } : {}) })
      fs.writeFileSync(path.join(OUT, name), Buffer.from(r.result.data, 'base64'))
      console.log('✓', name)
    }

    // 1. Editor, dark, inline – caught mid-change with the Pixel Junior talking.
    //    The demo files were all created in this session, so "whole session" would
    //    mark everything – show the edit that is happening instead.
    await go({ view: 'editor', theme: 'dark', diff: 'inline', buddy: true, scope: 'edit' })
    liveChange()
    await sleep(1500)
    await page.send('Runtime.evaluate', { expression: "document.querySelector('.bubble').textContent = 'A TODO. Future you will love that.'; document.querySelector('.bubble').classList.add('show')" })
    await sleep(300)
    await shot('editor-dark.png')

    // 2. Side by side, dark
    await go({ view: 'editor', theme: 'dark', diff: 'split', buddy: true, scope: 'edit' })
    await shot('side-by-side-dark.png')

    // 3. Cards, light
    await go({ view: 'cards', theme: 'light', diff: 'inline', buddy: true })
    await shot('cards-light.png')

    // 4. Pixel Junior close-up with a speech bubble
    await go({ view: 'editor', theme: 'dark', diff: 'inline', buddy: true })
    await page.send('Runtime.evaluate', { expression: "document.querySelector('.bubble').textContent = 'Writing tests? Who ARE you?'; document.querySelector('.bubble').classList.add('show')" })
    await sleep(400)
    await shot('pixel-junior.png', { x: 0, y: 860 - 260, width: 260, height: 260 })

    // 5. Werner close-up with a speech bubble
    await go({ view: 'editor', theme: 'dark', diff: 'inline', buddy: true, avatar: 'werner' })
    await js("document.querySelector('.bubble').textContent = 'Round 3 on app.js. Tricky spot?'; document.querySelector('.bubble').classList.add('show')")
    await sleep(400)
    await shot('werner.png', { x: 0, y: 860 - 300, width: 260, height: 300 })

    // 6. Settings panel – with the real defaults (the shots above use instant changes,
    //    and the update check is off here)
    await go({ view: 'editor', theme: 'dark', diff: 'inline', buddy: true, dwell: 3 })
    await js('toggleSettings(true)')
    await sleep(600)
    await js("document.getElementById('about-version').textContent = 'Watch \\'Em Code 0.4.0 · up to date'; document.getElementById('check-update').hidden = false")
    await shot('settings.png', await rectOf('#settings', 12))

    // 7. The "+" menu with "Watch a folder"
    await go({ view: 'editor', theme: 'dark', diff: 'inline', buddy: true })
    await js('toggleSessionMenu(true)')
    await sleep(900)
    await shot('add-menu.png', await rectOf('#session-menu', 12))

    // 8. A watched folder (no agent log involved): a landing page someone edits
    const site = path.join(HOME, 'projects', 'landing-page')
    fs.mkdirSync(site, { recursive: true })
    fs.writeFileSync(path.join(site, 'index.html'), SITE_HTML)
    await go({ view: 'editor', theme: 'light', diff: 'inline', buddy: true, scope: 'edit' })
    await js(`watchFolder(${JSON.stringify(site)})`) // what "+ → paste a path" does
    await sleep(1500)
    fs.writeFileSync(path.join(site, 'index.html'), SITE_HTML.replace('<p>Ship faster.</p>', '<p>Ship faster.</p>\n    <p class="tagline">Now with folders – watch any agent, or none.</p>\n    <a class="cta" href="#download">Download</a>'))
    await sleep(1800)
    await js("document.querySelector('.bubble').classList.remove('show')")
    await shot('folder-light.png')

    // 9. The logo on its own, dark and light (README header)
    for (const theme of ['dark', 'light']) {
      await go({ view: 'editor', theme, diff: 'inline', buddy: false })
      await shot(`logo-${theme}.png`, await rectOf('#logo', 10))
    }

    page.close()
  } finally {
    chrome.kill()
    server.kill()
    await sleep(300)
    fs.rmSync(HOME, { recursive: true, force: true })
    fs.rmSync(profile, { recursive: true, force: true })
  }
}

main().catch(e => {
  console.error(e)
  process.exit(1)
})
