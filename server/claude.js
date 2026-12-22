'use strict'
// Source: Claude Code session logs (~/.claude/projects/<project>/<session>.jsonl).

const fs = require('fs')
const path = require('path')
const { PROJECTS, ACTIVE_MS, MAX_SESSIONS, MAX_AFTER } = require('./config')
const { applyPatch, unapplyPatch, lineDiff } = require('./diff')
const { normText, normLine, displayPath } = require('./text')
const { repoFor, checkRepos } = require('./repos')
const { committedText } = require('./git')
const { sessions, nextSeq, rememberBase, relFor, sessionInfo, keepLatest, scheduleReset, primary, snapshotV1, emitChanges } = require('./sessions')
const { broadcast } = require('./bus')

// ---------------------------------------------------------------------------
// Reading the logs

/** All session logs: ~/.claude/projects/<project>/<session>.jsonl */
function listSessionFiles() {
  const out = []
  let projects = []
  try {
    projects = fs.readdirSync(PROJECTS, { withFileTypes: true })
  } catch {
    return out
  }
  for (const p of projects) {
    if (!p.isDirectory()) continue
    const dir = path.join(PROJECTS, p.name)
    let entries = []
    try {
      entries = fs.readdirSync(dir)
    } catch {
      continue
    }
    for (const name of entries) {
      if (!name.endsWith('.jsonl')) continue
      const file = path.join(dir, name)
      try {
        out.push({ file, dir, id: name.slice(0, -6), mtime: fs.statSync(file).mtimeMs })
      } catch {}
    }
  }
  return out
}

/** Subagent logs live in <session>/subagents/*.jsonl. */
function subagentLogs(s) {
  const dir = path.join(s.dir, s.id, 'subagents')
  try {
    return fs
      .readdirSync(dir)
      .filter(n => n.endsWith('.jsonl'))
      .map(n => path.join(dir, n))
  } catch {
    return []
  }
}

/** Title the user gave the session (if any). */
function sessionTitle(s) {
  try {
    const o = JSON.parse(fs.readFileSync(path.join(s.dir, s.id, 'custom-title.json'), 'utf8'))
    return typeof o.customTitle === 'string' ? o.customTitle : ''
  } catch {
    return ''
  }
}

/** Turns a toolUseResult into a change, or null. */
function toChange(entry, seq) {
  const r = entry && entry.toolUseResult
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null
  const filePath = r.filePath || r.notebook_path || r.file_path
  if (typeof filePath !== 'string' || !filePath) return null

  let hunks = []
  if (Array.isArray(r.structuredPatch)) {
    hunks = r.structuredPatch
      .filter(h => h && Array.isArray(h.lines))
      .map(h => ({
        oldStart: Number(h.oldStart) || 0,
        oldLines: Number(h.oldLines) || 0,
        newStart: Number(h.newStart) || 0,
        newLines: Number(h.newLines) || 0,
        lines: h.lines.map(normLine),
      }))
  }

  // "update" means the file existed, even if the log has no old content
  const isCreate = r.type === 'create' || (r.type !== 'update' && r.originalFile === null && 'content' in r)
  let needsBase = false

  // Whole-file write (Write tool) without a patch: compute the real diff from
  // the old content instead of showing every line as added.
  if (hunks.length === 0 && typeof r.originalFile === 'string' && typeof r.content === 'string') {
    hunks = lineDiff(normText(r.originalFile), normText(r.content))
    if (!hunks.length) return null // nothing actually changed
  }

  // New file (or old content unknown): content as all-"+" lines.
  if (hunks.length === 0) {
    const text =
      typeof r.content === 'string'
        ? r.content
        : typeof r.new_source === 'string'
          ? r.new_source
          : typeof r.newString === 'string'
            ? r.newString
            : null
    if (text === null) return null
    const lines = text === '' ? [] : text.replace(/\n$/, '').split('\n')
    hunks = [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: lines.length, lines: lines.map(l => '+' + normLine(l)) }]
    needsBase = !isCreate // existed before: readNew diffs against the last version it knows
  }

  // File content after the change, for the editor view.
  let after = null
  if (typeof r.content === 'string' && (r.type === 'create' || r.type === 'update')) after = normText(r.content)
  else if (typeof r.originalFile === 'string' && Array.isArray(r.structuredPatch)) after = applyPatch(normText(r.originalFile), hunks)
  if (after !== null && after.length > MAX_AFTER) after = null

  let added = 0
  let removed = 0
  for (const h of hunks)
    for (const l of h.lines) {
      if (l[0] === '+') added++
      else if (l[0] === '-') removed++
    }

  // Content before this change: empty for a new file, else the log's old content.
  const before = isCreate ? '' : typeof r.originalFile === 'string' ? normText(r.originalFile) : null

  const cwd = typeof entry.cwd === 'string' ? entry.cwd : ''
  return {
    before,
    id: seq,
    filePath,
    rel: displayPath(filePath, cwd),
    kind: isCreate ? 'create' : 'update',
    needsBase,
    hunks,
    added,
    removed,
    after,
    ts: Date.parse(entry.timestamp) || Date.now(),
  }
}

function addSession(info) {
  const s = {
    ...info,
    cwd: '', // where the session started: its project folder, for good
    here: '', // where the agent is now (cd, worktrees)
    prompt: '', // the first thing the user asked
    title: sessionTitle(info),
    changes: [],
    logs: new Map(),
    contents: new Map(),
    bases: new Map(), // file -> content when it first changed in this session (for the session diff)
    tools: { edit: 0, shell: 0, mcp: 0 }, // tool calls seen, for the status view
    // git fallback: repo root -> { head, dirty: Set<rel>, ready }
    git: { repos: new Map(), roots: [], found: 0, busy: false, wanted: true, last: 0, count: 0 },
  }
  sessions.set(s.id, s)
  const fresh = []
  for (const file of [s.file, ...subagentLogs(s)]) readNew(s, file, fresh)
  settle(s, fresh, false)
  s.changes = fresh
  keepLatest(s, fresh)
  return s
}

/** Does a file content match the new lines of the hunks? */
function matches(text, hunks) {
  const lines = text.split('\n')
  for (const h of hunks) {
    let n = h.newStart - 1
    for (const l of h.lines) {
      if (l[0] !== ' ' && l[0] !== '+') continue
      if (lines[n] !== l.slice(1)) return false
      n++
    }
  }
  return true
}

/** The file on disk – but only if it is the result of this change. */
function fromDisk(file, hunks) {
  try {
    if (fs.statSync(file).size > MAX_AFTER) return null
    const disk = normText(fs.readFileSync(file, 'utf8'))
    return matches(disk, hunks) ? disk : null
  } catch {
    return null
  }
}

function count(c) {
  c.added = c.removed = 0
  for (const h of c.hunks)
    for (const l of h.lines) {
      if (l[0] === '+') c.added++
      else if (l[0] === '-') c.removed++
    }
}

/**
 * Works out the file contents for changes just read from the logs, file by
 * file, and puts them in order.
 *
 * Most entries only carry a patch, not the file. The content after a change
 * is then the last version we know plus that patch – or, if we never saw the
 * file, what's on disk now. Several edits of one file often arrive in one go
 * (a few quick edits; a whole session read at start), and then the disk shows
 * the state after the last of them: that one is taken from disk and the
 * earlier ones are worked out backwards, patch by patch. Patches are only
 * applied where they fit exactly, so a content is either right or unknown.
 */
function settle(s, fresh, live) {
  fresh.sort((a, b) => a.ts - b.ts)
  const byFile = new Map()
  for (const c of fresh) {
    c.id = nextSeq()
    if (!byFile.has(c.filePath)) byFile.set(c.filePath, [])
    byFile.get(c.filePath).push(c)
  }
  for (const [file, list] of byFile) {
    const seen = s.contents.get(file)
    const known = typeof seen === 'string' ? seen : null // the version before these changes, if we have it
    let prev = known
    // Forwards: from the last version we know.
    for (const c of list) {
      if (c.needsBase) {
        // A whole-file write without the old content: diff against the last
        // version we know. git HEAD only for changes happening now – for old
        // history HEAD may already be newer.
        const old = prev !== null ? prev : live ? committedText(file) : null
        if (typeof old === 'string' && typeof c.after === 'string') {
          c.hunks = lineDiff(old, c.after)
          count(c)
          c.needsBase = false
          if (c.before === null) c.before = old
        }
      }
      if (c.after === null && prev !== null && !c.needsBase) c.after = applyPatch(prev, c.hunks)
      if (c.after !== null && c.after.length > MAX_AFTER) c.after = null
      prev = c.after
    }
    // Backwards: from the file on disk, through the patches.
    const last = list[list.length - 1]
    if (last.after === null && !last.needsBase) last.after = fromDisk(file, last.hunks)
    for (let k = list.length - 2; k >= 0; k--) {
      const next = list[k + 1]
      // not across a new file (it may have been deleted in between) or a write whose old content is unknown
      if (list[k].after === null && typeof next.after === 'string' && next.kind !== 'create' && !next.needsBase)
        list[k].after = unapplyPatch(next.after, next.hunks)
    }

    // Content before the first of them, for the session diff: what the log
    // says, else the content after it with its patch taken back out (exact),
    // else the last version we knew. Not that one first: a look at the repo
    // may have seen the file between the edit and its log line – then the
    // "last version we knew" already contains the edit.
    const first = list[0]
    let before = typeof first.before === 'string' ? first.before : null
    if (before === null && typeof first.after === 'string' && first.kind !== 'create' && !first.needsBase) before = unapplyPatch(first.after, first.hunks)
    if (before === null) before = known
    rememberBase(s, first, before, live)

    if (typeof last.after === 'string') s.contents.set(file, last.after)
    else s.contents.delete(file)
    const repo = repoFor(path.dirname(file))
    for (const c of list) {
      c.repo = repo
      delete c.needsBase
      delete c.before
    }
  }
  return fresh
}

/**
 * Counts the agent's tool calls. Only Edit/Write/NotebookEdit leave a diff in
 * the log; files changed through the shell or MCP tools stay invisible.
 */
const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit'])
// Shell commands that probably write files (a heuristic, not a parser).
const SHELL_WRITE =
  /\bsed\s+(-\w*\s+)*-i|\bperl\s+(-\w*\s+)*-\w*i|\btee\b|<<-?\s*['"]?\w|(^|[^\d&2])>{1,2}\s*(?!\/dev\/null|&)[\w./~$"']|\bgit\s+(apply|am|checkout\s+--|restore)\b|\bpatch\b|\b(mv|cp|rm|touch|truncate)\s|Set-Content|Out-File|Add-Content/
// MCP tools whose name sounds like changing something and that get a file path.
const MCP_WRITE = /write|update|edit|create|replace|patch|insert|move|\bmv\b|delete|rm$|remove|save/i
const hasPathArg = input =>
  !!input && typeof input === 'object' && Object.keys(input).some(k => /^(file_?path|path|file_?name|source_?path|target_?path|uri)$/i.test(k))
function countTools(s, entry) {
  const content = entry.message && entry.message.content
  if (entry.type !== 'assistant' || !Array.isArray(content)) return
  for (const c of content) {
    if (!c || c.type !== 'tool_use' || typeof c.name !== 'string') continue
    if (EDIT_TOOLS.has(c.name)) s.tools.edit++
    else if (c.name === 'Bash' || c.name === 'PowerShell') {
      const cmd = c.input && typeof c.input.command === 'string' ? c.input.command : ''
      if (SHELL_WRITE.test(cmd)) s.tools.shell++
    } else if (c.name.startsWith('mcp__') && MCP_WRITE.test(c.name.split('__').pop()) && hasPathArg(c.input)) s.tools.mcp++
  }
}

/** What the user typed, if this log entry is a prompt (not a tool result or something the app added). */
function firstPrompt(e) {
  if (!e || e.type !== 'user' || e.isMeta || !e.message) return ''
  const c = e.message.content
  const text = typeof c === 'string' ? c : Array.isArray(c) ? (c.find(x => x && x.type === 'text') || {}).text : ''
  if (typeof text !== 'string' || !text || text.startsWith('<') || text.startsWith('Caveat:')) return ''
  return text.replace(/\s+/g, ' ').trim().slice(0, 90)
}

/** One log line: where the agent is, which tools it used, and the change it made (if any). */
function readLine(s, line, sink) {
  if (!line.includes('toolUseResult') && !line.includes('"cwd"')) return
  let entry
  try {
    entry = JSON.parse(line)
  } catch {
    return
  }
  if (!entry || typeof entry !== 'object') return
  if (typeof entry.cwd === 'string' && entry.cwd) {
    // The project is where the session started. The agent moves around (cd,
    // worktrees) – the tab's name and the files' paths must not move with it.
    if (!s.cwd) s.cwd = entry.cwd
    if (!entry.isSidechain && entry.cwd !== s.here) {
      s.here = entry.cwd
      s.git.found = 0 // maybe a repo we don't scan yet (a worktree): look again
    }
  }
  if (!s.started && entry.timestamp) s.started = Date.parse(entry.timestamp) || 0
  if (!s.prompt && !entry.isSidechain) s.prompt = firstPrompt(entry)
  countTools(s, entry)
  const change = toChange(entry, 0)
  if (change) {
    change.rel = relFor(s, change.filePath)
    sink.push(change)
  } else if (entry.toolUseResult) s.git.wanted = true // a tool finished that may have changed files
}

const READ_CHUNK = 8 * 1024 * 1024

/**
 * Reads new complete lines of a log file. Changes go to `sink` as they are in
 * the log; settle() works out their file contents afterwards.
 */
function readNew(s, file, sink) {
  let log = s.logs.get(file)
  if (!log) {
    log = { offset: 0, rest: null }
    s.logs.set(file, log)
  }
  let size
  try {
    size = fs.statSync(file).size
  } catch {
    return
  }
  if (size < log.offset) {
    log.offset = 0
    log.rest = null
  }
  if (size === log.offset) return

  let fd
  try {
    fd = fs.openSync(file, 'r')
  } catch {
    return // gone or not readable right now: try again next time
  }
  try {
    // In pieces: a log can have hundreds of MB. Lines are cut as bytes, so a
    // character that sits across two pieces (or isn't written completely yet)
    // stays whole.
    const buf = Buffer.allocUnsafe(Math.min(READ_CHUNK, size - log.offset))
    while (log.offset < size) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, size - log.offset), log.offset)
      if (n <= 0) break
      log.offset += n
      const data = log.rest ? Buffer.concat([log.rest, buf.subarray(0, n)]) : buf.subarray(0, n)
      const end = data.lastIndexOf(10)
      log.rest = end + 1 < data.length ? Buffer.from(data.subarray(end + 1)) : null // keep the incomplete last line
      if (end < 0) continue
      for (const line of data.toString('utf8', 0, end).split('\n')) readLine(s, line, sink)
    }
  } catch (e) {
    console.error(`Could not read ${file}:`, e.message)
  } finally {
    fs.closeSync(fd)
  }
}

function poll() {
  for (const s of sessions.values()) {
    if (s.kind === 'folder') continue // watched folders have no log
    try {
      const fresh = []
      for (const file of [s.file, ...subagentLogs(s)]) readNew(s, file, fresh)
      emitChanges(s, settle(s, fresh, true))
    } catch (e) {
      console.error('Reading a session log failed:', e.message)
    }
  }
}

/** Sessions the user opened by hand ("+" in the tab bar): watched even when old. */
const pinned = new Set()

/**
 * Logs waiting to be read. A long session's log takes a moment; reading them
 * one per turn keeps the server answering in between (the page reopens all its
 * tabs at once after a restart).
 */
const loading = new Map() // id -> log file info
let loadingNext = false
function loadNext() {
  loadingNext = false
  const [id, f] = loading.entries().next().value || []
  if (id === undefined) return
  loading.delete(id)
  try {
    if (!sessions.has(id)) addSession(f)
  } catch (e) {
    console.error('Reading a session log failed:', e.message)
  }
  if (loading.size) {
    loadingNext = true
    setImmediate(loadNext)
  } else scheduleReset() // all there: one rebuild for the page
}

let lastPrimary = null
function scan() {
  const now = Date.now()
  const files = listSessionFiles().sort((a, b) => b.mtime - a.mtime)
  const wanted = files.filter((f, i) => i === 0 || now - f.mtime < ACTIVE_MS).slice(0, MAX_SESSIONS)
  for (const f of files) if (pinned.has(f.id) && !wanted.includes(f)) wanted.push(f)
  const wantedIds = new Set(wanted.map(f => f.id))
  let changed = false

  for (const [id, s] of [...sessions])
    if (s.kind !== 'folder' && !wantedIds.has(id)) {
      sessions.delete(id)
      changed = true
    }
  for (const id of [...loading.keys()]) if (!wantedIds.has(id)) loading.delete(id)
  for (const f of wanted) {
    const s = sessions.get(f.id)
    if (!s) loading.set(f.id, f)
    else {
      const title = sessionTitle(s)
      if (s.mtime !== f.mtime || title !== s.title) {
        s.mtime = f.mtime
        s.title = title
        broadcast(2, 'session', sessionInfo(s))
      }
    }
  }
  if (loading.size && !loadingNext) {
    loadingNext = true
    setImmediate(loadNext)
  }
  checkRepos()
  if (changed) scheduleReset()

  const p = primary()
  if (p && p !== lastPrimary) {
    lastPrimary = p
    console.log(`Most active session: ${p.id}`)
    broadcast(1, 'reset', snapshotV1())
  }
}

// ---------------------------------------------------------------------------
// Session list for the "+" menu: the most recent sessions, open or not.

const LIST_MAX = 40
const headCache = new Map() // id -> { cwd, prompt }

/** Project folder and first prompt, read from the start of a log (cached). */
function sessionHead(f) {
  if (headCache.has(f.id)) return headCache.get(f.id)
  const head = { cwd: '', prompt: '' }
  let fd
  try {
    fd = fs.openSync(f.file, 'r')
    const buf = Buffer.alloc(256 * 1024)
    const n = fs.readSync(fd, buf, 0, buf.length, 0)
    for (const line of buf.toString('utf8', 0, n).split('\n')) {
      if (head.cwd && head.prompt) break
      if (!line.includes('"cwd"') && !line.includes('"type":"user"')) continue
      let e
      try {
        e = JSON.parse(line)
      } catch {
        continue
      }
      if (!head.cwd && typeof e.cwd === 'string') head.cwd = e.cwd
      if (!head.prompt) head.prompt = firstPrompt(e)
    }
  } catch {
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
  if (head.cwd && head.prompt) headCache.set(f.id, head) // retry later while the log is still (nearly) empty
  return head
}

function sessionList() {
  return listSessionFiles()
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, LIST_MAX)
    .map(f => {
      const head = sessionHead(f)
      return {
        id: f.id,
        title: sessionTitle(f),
        project: head.cwd ? path.basename(head.cwd) : '',
        cwd: head.cwd,
        prompt: head.prompt,
        active: f.mtime,
        watched: sessions.has(f.id),
      }
    })
}

module.exports = { listSessionFiles, subagentLogs, sessionTitle, toChange, addSession, readNew, settle, poll, pinned, scan, sessionList }
