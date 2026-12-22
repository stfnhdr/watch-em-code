'use strict'
// The watched sessions and their changes – whatever source they come from.

const fs = require('fs')
const path = require('path')
const { MAX_AFTER } = require('./config')
const { repos, repoInfo, repoFor, worktreeOf, onHeadMoved } = require('./repos')
const { textAtSessionStart, headText, headSha, forgetHead } = require('./git')
const { readText, same, displayPath } = require('./text')
const { lineDiff } = require('./diff')
const { broadcast } = require('./bus')

// ---------------------------------------------------------------------------
// Watched sessions

const QUIET_MS = 2 * 60 * 1000
let seq = 0
/** id -> { id, file, dir, mtime, cwd, title, changes[], logs: Map } */
const sessions = new Map()

/**
 * First time a file changes in a session: remember its content before that
 * change. The UI diffs it against the current content to show what changed in
 * the session overall – also edits that never made it into the log.
 *
 * `before` is the content right before that change (from the log, or the last
 * version we knew): exact, and work that was already there – uncommitted, or
 * another session's – stays out of this session's diff. Only when it is
 * unknown: the committed state when the session started.
 */
function rememberBase(s, c, before, live = true) {
  if (s.bases.has(c.filePath)) return
  const known = typeof before === 'string' && before.length <= MAX_AFTER
  if (!known && !live) {
    // Reading old history at start: ask git later, when the page wants it –
    // keeps the server responsive while it starts.
    s.bases.set(c.filePath, { lazy: true })
    return
  }
  const base = known ? before : textAtSessionStart(s, c.filePath)
  s.bases.set(c.filePath, base)
  if (!live) return
  c.base = base // sent along with this first change
  c.head = headText(c.filePath)
}

/** Turn bases noted while reading old history into real content. */
function resolveBases(s) {
  for (const [file, v] of s.bases) {
    if (!v || typeof v !== 'object' || !v.lazy) continue
    s.bases.set(file, textAtSessionStart(s, file))
  }
}

/** HEAD versions of a session's files (all, or only those in one repo). */
function headContents(s, root = null) {
  const out = {}
  for (const file of s.bases.keys()) {
    if (root && repoFor(path.dirname(file)) !== root) continue
    const t = headText(file)
    if (t !== null) out[file] = t
  }
  return out
}

/**
 * A repo's HEAD moved (commit, checkout, pull …): every tab with files in it
 * gets the new committed versions, for "Compare with: Last commit". Noticed
 * twice – by the look at .git every two seconds and by the git scans – and
 * sent once.
 */
const headSent = new Map() // root -> commit the page knows about
function headsMoved(root, rescan = true) {
  forgetHead(root)
  const sha = headSha(root)
  const news = headSent.get(root) !== sha
  headSent.set(root, sha)
  for (const s of sessions.values()) {
    if (news) {
      const heads = headContents(s, root)
      if (Object.keys(heads).length) broadcast(2, 'heads', { sessionId: s.id, heads })
    }
    // and have a look whether files changed along with it (checkout, pull, reset)
    if (rescan && s.git.roots.includes(root)) s.git.wanted = true
  }
}
onHeadMoved(headsMoved)

/**
 * How a file is shown in a tab: relative to the tab's project folder. Files in
 * a worktree of the project's repo get a short branch of their own
 * ("⎇ name/src/a.js") instead of the long way there (.claude/worktrees/name/…).
 */
function relFor(s, file) {
  const root = repoFor(path.dirname(file))
  const home = s.cwd ? repoFor(s.cwd) : null
  if (root && home && root !== home && worktreeOf(root) === home) return `⎇ ${path.basename(root)}/${path.relative(root, file).split(path.sep).join('/')}`
  return displayPath(file, s.cwd)
}

function sessionInfo(s) {
  const last = s.changes.length ? s.changes[s.changes.length - 1].ts : 0
  return {
    id: s.id,
    kind: s.kind || 'claude', // 'claude' (session log) or 'folder' (watched folder)
    project: s.cwd ? path.basename(s.cwd) : '',
    cwd: s.cwd,
    title: s.title,
    prompt: s.prompt || '', // first thing the user asked: names a tab that has no title
    started: s.started || 0,
    repo: repoFor(s.cwd),
    active: s.mtime,
    lastChange: last,
    count: s.changes.length,
  }
}

/**
 * The app may run for days: keep the full file content only on the newest
 * change of each file (the page does the same). Call after adding changes.
 */
function keepLatest(s, added) {
  if (!s.latest) s.latest = new Map() // file -> its newest change
  for (const c of added) {
    const prev = s.latest.get(c.filePath)
    if (prev && prev !== c) prev.after = null
    s.latest.set(c.filePath, c)
  }
}

/**
 * Files of a session whose content on disk differs from the newest version we
 * know (edits that never made it into the log, or unknown content). The UI
 * shows and diffs what's really there now – like git diff.
 */
function currentContents(s) {
  const out = {}
  // A Claude session can't have changed a file after it went quiet: what
  // happened to the file later (other sessions, you) isn't shown as its work.
  const last = s.changes.length ? s.changes[s.changes.length - 1].ts : 0
  const until = s.kind === 'folder' ? Infinity : Math.max(s.mtime || 0, last) + QUIET_MS
  for (const [file, c] of s.latest || []) {
    if (!s.bases.has(file)) continue // only needed for the session diff
    try {
      if (fs.statSync(file).mtimeMs > until) continue
    } catch {
      continue
    }
    const disk = readText(file)
    if (typeof disk === 'string' && disk !== c.after) out[file] = disk
  }
  return out
}

function snapshotV2() {
  return {
    sessions: [...sessions.values()].map(s => (resolveBases(s), {
      ...sessionInfo(s),
      changes: s.changes.map(c => ({ ...c, base: undefined, head: undefined })),
      bases: Object.fromEntries(s.bases),
      heads: headContents(s),
      nows: currentContents(s),
    })),
    repos: [...repos.values()].map(repoInfo),
  }
}

/**
 * Tabs were added or removed: the page gets everything anew. Several at once
 * (the page reopening its tabs after a restart) make one rebuild, not one each.
 */
let resetTimer = null
function scheduleReset() {
  if (resetTimer) return
  resetTimer = setTimeout(() => {
    resetTimer = null
    broadcast(2, 'reset', snapshotV2())
  }, 40)
}

// For the earlier, simpler view (/base/): only the most recently active Claude session.
function primary() {
  let best = null
  for (const s of sessions.values()) if (s.kind !== 'folder' && (!best || s.mtime > best.mtime)) best = s
  return best
}
function snapshotV1() {
  const s = primary()
  return {
    sessionId: s ? s.id : null,
    cwd: s ? s.cwd : '',
    project: s && s.cwd ? path.basename(s.cwd) : '',
    changes: s ? s.changes.map(c => ({ ...c, after: undefined, base: undefined, head: undefined })) : [],
  }
}

function emitChanges(s, fresh) {
  if (!fresh.length) return
  // Removed while a scan was running (e.g. a watched folder): sending it now
  // would bring its tab back in the page.
  if (sessions.get(s.id) !== s) return
  fresh.sort((a, b) => a.ts - b.ts)
  const isPrimary = primary() === s
  for (const c of fresh) {
    s.changes.push(c)
    // A rebuild is on its way to the page anyway: it brings these along.
    if (!resetTimer) broadcast(2, 'change', { sessionId: s.id, change: c })
    if (isPrimary) broadcast(1, 'change', { ...c, after: undefined, base: undefined, head: undefined })
  }
  keepLatest(s, fresh)
  if (!resetTimer) broadcast(2, 'session', sessionInfo(s))
}

/** Next change id (shared by all sources). */
const nextSeq = () => ++seq

/** Size and time of a file whose content we can't show: enough to tell that it changed. */
function fileSig(file) {
  try {
    const st = fs.statSync(file)
    return `${st.size}:${st.mtimeMs}`
  } catch {
    return ''
  }
}

/**
 * Remember a file as it is now, without reporting a change (a baseline).
 * Content: string, undefined = missing, null = binary or too large.
 */
function noteFile(s, file, content) {
  if (!s.sigs) s.sigs = new Map() // file -> size and time, for files we can't show
  s.contents.set(file, content)
  if (content === null) s.sigs.set(file, fileSig(file))
  else s.sigs.delete(file)
}

/**
 * A file changed outside the log (found through git or a watched folder):
 * the change from `before` to `after` – or null if there's nothing to show.
 * Content: undefined = missing, null = binary or too large. Keeps s.contents
 * current – a deleted file is remembered as missing (undefined), so it counts
 * as new when it comes back. `source` gets "-deleted" appended when the file
 * is gone.
 */
function diffChange(s, file, before, after, { source, ts, repo = null }) {
  if (!s.born) s.born = new Set() // files that appeared empty: still new when their content arrives
  if (!s.sigs) s.sigs = new Map()
  if (before === null || after === null) {
    // Binary or too large: there is no text to compare – but say that it
    // changed (appeared, was replaced, is gone), with no lines to show.
    const was = s.sigs.get(file)
    noteFile(s, file, after)
    const changed = after === null ? before !== null || was !== s.sigs.get(file) : after === undefined
    if (!changed) return null
    return {
      id: nextSeq(),
      filePath: file,
      rel: relFor(s, file),
      kind: before === undefined ? 'create' : 'update',
      hunks: [],
      added: 0,
      removed: 0,
      after: null,
      ts,
      repo,
      source: after === undefined ? `${source}-deleted` : source,
      binary: true,
    }
  }
  if (before === undefined && after === undefined) return null
  if (same(before, after) || (before === undefined && after === '')) {
    if (before === undefined) s.born.add(file)
    if (after !== undefined) s.contents.set(file, after)
    return null
  }
  const hunks = lineDiff(before ?? '', after ?? '')
  if (!hunks.length) {
    s.contents.set(file, after) // e.g. an empty file deleted
    return null
  }
  let added = 0
  let removed = 0
  for (const h of hunks)
    for (const l of h.lines) {
      if (l[0] === '+') added++
      else if (l[0] === '-') removed++
    }
  const born = s.born.delete(file) && before === ''
  const change = {
    id: nextSeq(),
    filePath: file,
    rel: relFor(s, file),
    kind: before === undefined || born ? 'create' : 'update',
    hunks,
    added,
    removed,
    after: after ?? '',
    ts,
    repo,
    source: after === undefined ? `${source}-deleted` : source,
  }
  rememberBase(s, change, before ?? '')
  s.contents.set(file, after) // undefined: known to be gone
  return change
}

/**
 * A file deleted and a file created with the very same content, found in one
 * look: that's a rename. The new file then isn't "all new" – it carries on
 * from what the old one was compared with – and both say where they went.
 */
function pairRenames(s, fresh) {
  const text = (c, sign) => c.hunks.flatMap(h => h.lines.filter(l => l[0] === sign).map(l => l.slice(1))).join('\n')
  const gone = fresh.filter(c => !c.binary && typeof c.source === 'string' && c.source.endsWith('-deleted') && c.removed && !c.added)
  if (!gone.length) return
  for (const c of fresh) {
    if (c.kind !== 'create' || c.binary || !c.added || c.removed || !gone.length) continue
    const now = text(c, '+')
    const i = gone.findIndex(d => d.removed === c.added && text(d, '-') === now)
    if (i < 0) continue
    const [d] = gone.splice(i, 1)
    c.renamedFrom = d.rel
    d.renamedTo = c.rel
    const base = s.bases.get(d.filePath)
    const old = typeof base === 'string' ? base : c.after
    s.bases.set(c.filePath, old)
    if ('base' in c) c.base = old
    c.hunks = []
    c.added = 0
  }
}

module.exports = { sessions, nextSeq, diffChange, pairRenames, noteFile, relFor, rememberBase, resolveBases, headContents, headsMoved, sessionInfo, keepLatest, currentContents, snapshotV2, scheduleReset, primary, snapshotV1, emitChanges }
