'use strict'
// Source: any folder, watched directly (fs.watch). Works with every agent – or
// with none. Inside git repos, git decides what changed (and .gitignore keeps
// the noise out); elsewhere – or without git – a snapshot taken when watching
// starts is the base. Like the git fallback, only changes from the moment it
// starts are shown. What a folder's tab shows is kept across restarts.

const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const zlib = require('zlib')
const { promisify } = require('util')
const { execFile } = require('child_process')
const { DATA_DIR } = require('./config')
const { findRepos, gitUsable } = require('./git')
const { IGNORE_DIRS, IGNORE_FILES, ignored } = require('./ignore')
const { repoFor, onHeadMoved } = require('./repos')
const { sessions, nextSeq, diffChange, noteFile, keepLatest, emitChanges, sessionInfo, scheduleReset } = require('./sessions')
const { gitScan } = require('./shellwatch')
const { readText, readTextAsync } = require('./text')
const { broadcast } = require('./bus')

const deflateRaw = promisify(zlib.deflateRaw)

const FOLDERS_FILE = path.join(DATA_DIR, 'folders.json')
const STATE_DIR = path.join(DATA_DIR, 'folders') // what each folder's tab shows, kept across restarts
const STATE_SAVE_MS = 2000 // write this long after the last change
const STATE_MAX_CHANGES = 3000
const SNAP_MAX_FILES = 5000 // snapshot outside git: at most this many files ...
const SNAP_MAX_BYTES = 64 * 1024 * 1024 // ... and this much text
const SETTLE_MS = 300 // wait this long after the last event for a file
const GIT_SETTLE_MS = 400 // ... and for a git rescan

const folderId = dir => 'folder-' + crypto.createHash('sha1').update(dir).digest('hex').slice(0, 12)

/** Is this a folder we can and should watch? Returns an error text or ''. */
function checkFolder(dir) {
  if (!dir || !path.isAbsolute(dir)) return 'Please give a full path.'
  dir = path.resolve(dir) // "/Users/x/", "/Users/x/." … are the home folder too
  if (dir === path.resolve(os.homedir()) || path.dirname(dir) === dir) return 'That folder is too big to watch – pick a project folder.'
  try {
    if (!fs.statSync(dir).isDirectory()) return 'That is not a folder.'
    fs.readdirSync(dir)
  } catch (e) {
    return e.code === 'ENOENT' ? 'That folder does not exist.' : `No access to that folder (${e.code}).`
  }
  return ''
}

// ---------------------------------------------------------------------------
// Watching

function addFolder(dir, save = true) {
  dir = path.resolve(dir)
  const id = folderId(dir)
  if (sessions.has(id)) return sessions.get(id)
  const now = Date.now()
  // Through git where there is git; without it (not installed, WHC_GIT=0) a
  // folder inside a repo is watched like any other folder.
  const viaGit = gitUsable()
  const s = {
    id,
    kind: 'folder',
    file: null,
    dir: null,
    mtime: now,
    cwd: dir,
    title: path.basename(dir),
    started: now,
    changes: [],
    logs: new Map(),
    contents: new Map(),
    bases: new Map(),
    tools: { edit: 0, shell: 0, mcp: 0 },
    git: { repos: new Map(), roots: [], found: now, busy: false, wanted: false, last: 0, count: 0 },
    watch: { watcher: null, timers: new Map(), gitTimer: null, saveTimer: null, git: viaGit, snap: new Map(), snapDone: false, truncated: false, error: '', closed: false },
  }
  sessions.set(id, s)
  if (!save) restoreState(s) // watched before the restart: its tab shows what it showed

  // Git repos in the folder (the one it is in, plus nested ones): first scan only records their state.
  s.git.roots = viaGit ? findRepos(dir) : []
  if (s.git.roots.length) runGit(s)
  // Outside git: remember every file as it is now, as the base for later diffs.
  if (viaGit && repoFor(dir)) s.watch.snapDone = true
  else snapshot(s).catch(() => (s.watch.snapDone = true))

  try {
    s.watch.watcher = fs.watch(dir, { recursive: true }, (event, name) => onEvent(s, name))
    s.watch.watcher.on('error', e => (s.watch.error = e.message))
  } catch (e) {
    s.watch.error =
      e.code === 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM' ? 'Watching subfolders needs Node.js 20 or newer on this system.' : e.message
  }
  if (save) saveFolders()
  scheduleReset()
  return s
}

function removeFolder(id) {
  const s = sessions.get(id)
  if (!s || s.kind !== 'folder') return false
  s.watch.closed = true
  try {
    s.watch.watcher && s.watch.watcher.close()
  } catch {}
  for (const t of s.watch.timers.values()) clearTimeout(t)
  clearTimeout(s.watch.gitTimer)
  clearTimeout(s.watch.saveTimer)
  sessions.delete(id)
  fs.rm(stateFile(id), { force: true }, () => {})
  saveFolders()
  scheduleReset()
  return true
}

function onEvent(s, name) {
  if (s.watch.closed) return
  if (!name) return scheduleGit(s) // the system didn't say which file: ask git
  const rel = name.toString()
  if (ignored(rel)) return
  const file = path.join(s.cwd, rel)
  const root = s.watch.git ? repoFor(path.dirname(file)) : null
  if (root) {
    // A repo we didn't know yet (e.g. after `git init`, or nested deeper than
    // findRepos looks): add it, so the next event doesn't search again.
    if (!s.git.roots.includes(root)) s.git.roots = [...new Set([...findRepos(s.cwd), root])]
    return scheduleGit(s)
  }
  const w = s.watch
  clearTimeout(w.timers.get(file))
  w.timers.set(
    file,
    setTimeout(() => {
      w.timers.delete(file)
      fileChanged(s, file)
    }, SETTLE_MS),
  )
}

/** Inside git: let git say what changed (debounced). */
function scheduleGit(s, delay = GIT_SETTLE_MS) {
  clearTimeout(s.watch.gitTimer)
  s.watch.gitTimer = setTimeout(() => runGit(s), delay)
}

async function runGit(s) {
  if (s.watch.closed) return
  if (s.git.busy) return scheduleGit(s)
  s.git.wanted = false
  const before = s.changes.length
  await gitScan(s, s.git.roots)
  if (s.changes.length > before) touch(s)
  // A file was still being written: look again in a moment.
  if (s.git.wanted && !s.watch.closed) scheduleGit(s, 1300)
}

/** Something changed in the folder: that's what "active" means for its tab. */
function touch(s) {
  s.mtime = Date.now()
  broadcast(2, 'session', sessionInfo(s))
  clearTimeout(s.watch.saveTimer)
  s.watch.saveTimer = setTimeout(() => saveState(s), STATE_SAVE_MS)
}

// ---------------------------------------------------------------------------
// What a folder's tab shows, kept across restarts: its changes, what they are
// compared with, and when watching began. (What happens while the app is not
// running is not recorded as changes – but files already in the tab show what
// is on disk now.)

const stateFile = id => path.join(STATE_DIR, `${id}.json`)

const stateOf = s =>
  JSON.stringify({
    v: 1,
    dir: s.cwd,
    started: s.started,
    changes: s.changes.slice(-STATE_MAX_CHANGES).map(c => ({ ...c, base: undefined, head: undefined })),
    bases: [...s.bases].filter(([, text]) => typeof text === 'string'),
  })

function saveState(s, now = false) {
  clearTimeout(s.watch.saveTimer)
  s.watch.saveTimer = null
  if (s.watch.closed || sessions.get(s.id) !== s) return
  const file = stateFile(s.id)
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true })
    if (now) return fs.writeFileSync(file, stateOf(s))
    // via a second file, so a half-written one never replaces a good one
    fs.writeFile(`${file}.new`, stateOf(s), err => {
      if (!err) fs.rename(`${file}.new`, file, () => {})
    })
  } catch (e) {
    console.error('Could not save a folder\'s changes:', e.message)
  }
}

/** The app is about to quit: write what is still waiting. */
function saveStatesNow() {
  for (const s of sessions.values()) if (s.kind === 'folder' && s.watch.saveTimer) saveState(s, true)
}

function restoreState(s) {
  let d
  try {
    d = JSON.parse(fs.readFileSync(stateFile(s.id), 'utf8'))
  } catch {
    return
  }
  if (!d || d.v !== 1 || d.dir !== s.cwd || !Array.isArray(d.changes)) return
  s.started = Number(d.started) || s.started
  s.changes = d.changes
    .filter(c => c && typeof c.filePath === 'string' && Array.isArray(c.hunks) && typeof c.ts === 'number')
    .map(c => ({ ...c, id: nextSeq() }))
  keepLatest(s, s.changes)
  for (const pair of Array.isArray(d.bases) ? d.bases : []) if (Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string') s.bases.set(pair[0], pair[1])
  // The last version we knew of each file is what later changes are compared with.
  for (const [file, c] of s.latest) {
    if (typeof c.source === 'string' && c.source.endsWith('-deleted')) s.contents.set(file, undefined)
    else if (c.binary) noteFile(s, file, null)
    else if (typeof c.after === 'string') s.contents.set(file, c.after)
  }
  if (s.changes.length) s.mtime = s.changes[s.changes.length - 1].ts
}

/** Kept changes of folders that are no longer watched. */
function dropStaleStates() {
  let names = []
  try {
    names = fs.readdirSync(STATE_DIR)
  } catch {
    return
  }
  for (const n of names) if (!sessions.has(n.replace(/\.json(\.new)?$/, ''))) fs.rm(path.join(STATE_DIR, n), { force: true }, () => {})
}

// A commit changes no file in the folder, so no file event comes – but the tab
// wants the new committed versions and a look at what a checkout or pull changed.
onHeadMoved(root => {
  for (const s of sessions.values()) if (s.kind === 'folder' && !s.watch.closed && s.git.roots.includes(root)) scheduleGit(s)
})

/** Was this file created before we started watching? (No birth time, e.g. some Linux file systems: assume yes.) */
function existedBefore(s, file) {
  try {
    const born = fs.statSync(file).birthtimeMs
    return !born || born < s.started
  } catch {
    return false
  }
}

/** Outside git: diff against the last version we know (or the snapshot). */
function fileChanged(s, file) {
  if (s.watch.closed) return
  const w = s.watch
  const after = readText(file)
  const known = s.contents.has(file)
  const inSnap = w.snap.has(file)
  const before = known ? s.contents.get(file) : inSnap ? snapText(w, file) : undefined
  // a file we can't show: the snapshot kept its size and time, to tell whether it really changed
  if (!known && inSnap && before === null) (s.sigs || (s.sigs = new Map())).set(file, w.snap.get(file))
  w.snap.delete(file) // from now on s.contents holds the version we know
  // No base because the snapshot hasn't reached the file yet (or stopped
  // early)? If the file was already there when watching started, its old
  // content is unknown: take it as the base instead of showing it as new.
  if (!known && !inSnap && after !== undefined && (!w.snapDone || w.truncated) && existedBefore(s, file)) {
    noteFile(s, file, after)
    return
  }
  const change = diffChange(s, file, before, after, { source: 'watch', ts: Date.now() })
  if (!change) return
  emitChanges(s, [change])
  touch(s)
}

/**
 * Snapshot entries are kept compressed (source code shrinks to a fraction),
 * and only unpacked for the one file that changed.
 */
const snapText = (w, file) => {
  const v = w.snap.get(file)
  return Buffer.isBuffer(v) ? zlib.inflateRawSync(v).toString('utf8') : null // otherwise: binary or too large
}

const sigOf = async file => {
  try {
    const st = await fs.promises.stat(file)
    return `${st.size}:${st.mtimeMs}`
  } catch {
    return ''
  }
}

/**
 * Every text file outside git as it is now – the base for later diffs.
 * Reads without blocking the server, and stores compressed.
 */
async function snapshot(s) {
  const w = s.watch
  let files = 0
  let bytes = 0
  const walk = async dir => {
    if (w.closed || w.truncated) return
    let entries
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    if (w.git && entries.some(e => e.name === '.git')) return // a nested repo: git knows its state
    for (const e of entries) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) {
        if (!IGNORE_DIRS.has(e.name)) await walk(p)
        continue
      }
      if (!e.isFile() || IGNORE_FILES.test(e.name)) continue
      if (files >= SNAP_MAX_FILES || bytes >= SNAP_MAX_BYTES) {
        w.truncated = true
        return
      }
      if (w.snap.has(p) || s.contents.has(p)) continue // changed while we were walking
      const text = await readTextAsync(p)
      if (text === undefined || w.closed) continue
      if (w.snap.has(p) || s.contents.has(p)) continue // changed while we were reading
      // text: compressed. Binary or too large: just its size and time.
      w.snap.set(p, typeof text === 'string' ? await deflateRaw(text) : await sigOf(p))
      files++
      if (typeof text === 'string') bytes += text.length
    }
  }
  await walk(s.cwd)
  w.snapDone = true
}

// ---------------------------------------------------------------------------
// The list of watched folders, kept across restarts

function loadFolders() {
  let list = []
  try {
    list = JSON.parse(fs.readFileSync(FOLDERS_FILE, 'utf8'))
  } catch {}
  for (const dir of Array.isArray(list) ? list : []) if (typeof dir === 'string' && !checkFolder(dir)) addFolder(dir, false)
  dropStaleStates()
}

function saveFolders() {
  const list = [...sessions.values()].filter(s => s.kind === 'folder').map(s => s.cwd)
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true })
    fs.writeFileSync(FOLDERS_FILE, JSON.stringify(list, null, 2))
  } catch (e) {
    console.error('Could not save the folder list:', e.message)
  }
}

// ---------------------------------------------------------------------------
// Picking a folder with the system's own dialog (for the browser; the Mac and
// Windows app show their native picker themselves).

function pickFolder() {
  const done = (resolve, err, out) => resolve(err ? '' : String(out || '').trim().replace(/[\\/]$/, '') || '')
  return new Promise(resolve => {
    const opts = { timeout: 10 * 60 * 1000, windowsHide: true }
    if (process.platform === 'darwin')
      execFile('osascript', ['-e', 'try', '-e', 'POSIX path of (choose folder with prompt "Choose a folder to watch")', '-e', 'end try'], opts, (e, o) => done(resolve, e, o))
    else if (process.platform === 'win32')
      execFile(
        'powershell.exe',
        ['-NoProfile', '-STA', '-Command',
          "Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = 'Choose a folder to watch'; if ($d.ShowDialog() -eq 'OK') { [Console]::Out.Write($d.SelectedPath) }"],
        opts,
        (e, o) => done(resolve, e, o),
      )
    else execFile('zenity', ['--file-selection', '--directory', '--title=Choose a folder to watch'], opts, (e, o) => done(resolve, e, o))
  })
}

module.exports = { addFolder, removeFolder, loadFolders, saveStatesNow, checkFolder, pickFolder, folderId }
