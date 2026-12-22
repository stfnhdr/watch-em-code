'use strict'
// What the page remembers – settings, open and closed tabs, resets, the tree's
// width – kept here instead of in the browser's own storage. That storage
// belongs to one address: the Mac/Windows app, a browser window and a server
// that had to move to another port would each start from scratch.

const fs = require('fs')
const path = require('path')
const { DATA_DIR } = require('./config')

const FILE = path.join(DATA_DIR, 'prefs.json')
const MAX_BYTES = 512 * 1024
let prefs = null // key -> string
let timer = null

function load() {
  if (prefs) return prefs
  prefs = {}
  try {
    const o = JSON.parse(fs.readFileSync(FILE, 'utf8'))
    for (const [k, v] of Object.entries(o && typeof o === 'object' ? o : {})) if (typeof v === 'string') prefs[k] = v
  } catch {}
  return prefs
}

function write() {
  timer = null
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true })
    fs.writeFileSync(FILE, JSON.stringify(prefs, null, 1))
  } catch (e) {
    console.error('Could not save the settings:', e.message)
  }
}

/** Takes over the given keys (strings; null removes one). Returns false if it's too much. */
function setPrefs(changes) {
  const next = { ...load() }
  for (const [k, v] of Object.entries(changes && typeof changes === 'object' ? changes : {})) {
    if (!/^whc\.[\w.]{1,40}$/.test(k)) continue
    if (typeof v === 'string') next[k] = v
    else if (v === null) delete next[k]
  }
  if (JSON.stringify(next).length > MAX_BYTES) return false
  prefs = next
  if (!timer) timer = setTimeout(write, 300)
  return true
}

/** The app is about to quit: write what is still waiting. */
function savePrefsNow() {
  if (!timer) return
  clearTimeout(timer)
  write()
}

module.exports = { getPrefs: load, setPrefs, savePrefsNow }
