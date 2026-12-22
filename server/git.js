'use strict'
// Asking git: file versions in commits, nested repos, availability.

const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFile, execFileSync } = require('child_process')
const { MAX_AFTER } = require('./config')
const { normText } = require('./text')
const { repoFor } = require('./repos')

/**
 * The committed version of a file (git HEAD), or null. Used when a whole-file
 * write arrives without the old content and we never saw the file before.
 */
function committedText(file) {
  if (!gitUsable()) return null
  const root = repoFor(path.dirname(file))
  if (!root) return null
  try {
    const buf = gitNow(root, ['show', `HEAD:${relIn(root, file)}`])
    if (buf.length > MAX_AFTER || buf.includes(0)) return null
    return normText(buf.toString('utf8'))
  } catch {
    return null
  }
}

/** git, right now (blocks – only for single, quick questions). Throws if git says no. */
const gitNow = (root, args) =>
  execFileSync('git', ['--no-optional-locks', ...args], {
    cwd: root,
    timeout: 3000,
    maxBuffer: MAX_AFTER + 1,
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  })

/** A file in a commit: text, '' if the commit doesn't have it, null if binary, too large or unknown. */
function textIn(root, sha, rel) {
  try {
    const buf = gitNow(root, ['show', `${sha}:${rel}`])
    return buf.length > MAX_AFTER || buf.includes(0) ? null : normText(buf.toString('utf8'))
  } catch {
    try {
      return gitNow(root, ['ls-tree', '--name-only', sha, '--', rel]).toString().trim() ? null : ''
    } catch {
      return null
    }
  }
}

const relIn = (root, file) => path.relative(root, file).split(path.sep).join('/')

/**
 * The file as it was committed when the session started (the last commit
 * before its first log entry): '' if it didn't exist then, null if unknown.
 * Base for the session diff when nothing better is known – the log has no old
 * content and we never saw the file before (large files, old history).
 */
function textAtSessionStart(s, file) {
  const root = repoFor(path.dirname(file))
  if (!root || !s.started || !gitUsable()) return null
  try {
    if (!s.startCommit) s.startCommit = new Map()
    if (!s.startCommit.has(root))
      s.startCommit.set(root, gitNow(root, ['rev-list', '-1', `--before=@${Math.floor(s.started / 1000)}`, 'HEAD']).toString().trim())
    const sha = s.startCommit.get(root)
    return sha ? textIn(root, sha, relIn(root, file)) : null
  } catch {
    return null
  }
}

/**
 * The file in the repo's current HEAD commit: '' if it isn't committed, null
 * outside git or if unknown. Base for "Compare with: Last commit".
 *
 * Asked for every file of every tab whenever the page is (re)built, so both
 * answers are kept: which commit HEAD is (for a moment – a commit is noticed
 * through repos.js and through the git scans, see forgetHead) and the files
 * of that commit. After a commit only the files it touched are read again.
 */
const HEAD_KEEP_MS = 2000
const HEAD_MAX_FILES = 3000
const headShas = new Map() // root -> { sha, at }
const headFiles = new Map() // root -> { sha, texts: Map<rel, text> }

function headSha(root) {
  const hit = headShas.get(root)
  if (hit && Date.now() - hit.at < HEAD_KEEP_MS) return hit.sha
  let sha = ''
  try {
    sha = gitNow(root, ['rev-parse', '--verify', '-q', 'HEAD']).toString().trim()
  } catch {} // no commit yet
  headShas.set(root, { sha, at: Date.now() })
  return sha
}

/** HEAD of this repo moved (or may have): ask again next time. */
const forgetHead = root => headShas.delete(root)

function headText(file) {
  const root = repoFor(path.dirname(file))
  if (!root || !gitUsable()) return null
  const sha = headSha(root)
  if (!sha) return null
  let known = headFiles.get(root)
  if (!known || known.sha !== sha) {
    const texts = new Map()
    if (known) {
      // Carry over what the new commit(s) didn't touch.
      try {
        const touched = new Set(gitNow(root, ['diff', '--name-only', '--no-renames', '-z', known.sha, sha]).toString().split('\0'))
        for (const [rel, text] of known.texts) if (!touched.has(rel)) texts.set(rel, text)
      } catch {}
    }
    headFiles.set(root, (known = { sha, texts }))
  }
  const rel = relIn(root, file)
  if (known.texts.has(rel)) return known.texts.get(rel)
  const text = textIn(root, sha, rel)
  if (known.texts.size >= HEAD_MAX_FILES) known.texts.clear()
  known.texts.set(rel, text)
  return text
}

// ---------------------------------------------------------------------------
// Git fallback: files the agent changes through shell commands, scripts or MCP
// tools leave no diff in the log. For those we ask git which files changed in
// the session's repos and diff them against the last version we know.
// The first scan of a repo only records its state (existing uncommitted work
// is not shown as the agent's change).

const GIT_ENABLED = process.env.WHC_GIT !== '0'
const GIT_IDLE_MS = 8000 // rescan this often while a session is busy
const GIT_BUSY_MS = 3 * 60 * 1000 // ... i.e. had log activity this recently
const GIT_SETTLE_MS = 1200 // files younger than this: wait, an Edit may not be logged yet
const GIT_MAX_REPOS = 25
const SKIP_DIRS = new Set(['node_modules', 'Pods', 'DerivedData', 'build', 'dist', 'target', 'vendor', 'venv', 'Carthage'])
let gitVersion = null // null: unknown yet, '': not available

function git(cwd, args, encoding = 'utf8') {
  return new Promise(resolve => {
    execFile('git', ['--no-optional-locks', ...args], { cwd, encoding, maxBuffer: 64 * 1024 * 1024, timeout: 10000, windowsHide: true }, (err, out) =>
      resolve(err ? null : out),
    )
  })
}

function checkGit() {
  if (!GIT_ENABLED) return
  execFile('git', ['--version'], { timeout: 5000, windowsHide: true }, (err, out) => {
    gitVersion = err ? '' : String(out).trim().replace(/^git version\s*/, '')
  })
}

/** The session's repo plus nested repos below its folder (e.g. a master repo with subrepos). */
function findRepos(cwd) {
  const out = new Set()
  const top = repoFor(cwd)
  if (top) out.add(top)
  if (cwd === os.homedir() || path.dirname(cwd) === cwd) return [...out] // too broad to search
  const walk = (dir, depth) => {
    if (depth > 3 || out.size >= GIT_MAX_REPOS) return
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    if (depth > 0 && entries.some(e => e.name === '.git') && repoFor(dir) === dir) out.add(dir)
    for (const e of entries)
      if (e.isDirectory() && !e.name.startsWith('.') && !SKIP_DIRS.has(e.name)) walk(path.join(dir, e.name), depth + 1)
  }
  walk(cwd, 0)
  return [...out]
}

/** Version of a file in a commit: undefined = not there, null = binary or too large. */
async function textAt(root, commit, rel) {
  if (!commit) return undefined
  const buf = await git(root, ['show', `${commit}:${rel.split(path.sep).join('/')}`], 'buffer')
  if (buf === null) return undefined
  if (buf.length > MAX_AFTER || buf.includes(0)) return null
  return normText(buf.toString('utf8'))
}

const getGitVersion = () => gitVersion

/** May git be asked at all? Not when it is turned off (WHC_GIT=0) or known to be missing. */
const gitUsable = () => GIT_ENABLED && gitVersion !== ''

module.exports = { gitUsable, GIT_ENABLED, GIT_IDLE_MS, GIT_BUSY_MS, GIT_SETTLE_MS, GIT_MAX_REPOS, SKIP_DIRS, getGitVersion, git, checkGit, findRepos, textAt, committedText, textAtSessionStart, headText, headSha, forgetHead }
