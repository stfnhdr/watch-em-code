'use strict'
// Git repos and branches, read straight from .git/HEAD (no git call needed).

const fs = require('fs')
const path = require('path')
const { broadcast } = require('./bus')

// ---------------------------------------------------------------------------
// Git: branch per repo, read straight from .git/HEAD (no git call needed).
// We search upwards from the file's folder for the nearest .git – for
// nested repos and submodules that is automatically the innermost one.

const repos = new Map() // root folder -> { root, name, headFile, branch, stamp }
const dirRepo = new Map() // folder -> root folder | null (cache)
const moved = [] // called with the root when a repo's HEAD moves (commit, checkout, pull, reset …)

/** Tell me when a repo's HEAD moves. */
const onHeadMoved = fn => moved.push(fn)

function readBranch(headFile) {
  try {
    const head = fs.readFileSync(headFile, 'utf8').trim()
    const m = /^ref:\s*refs\/heads\/(.+)$/.exec(head)
    return m ? m[1] : head.slice(0, 7) // detached: short commit
  } catch {
    return ''
  }
}

const repoInfo = r => ({ root: r.root, name: r.name, branch: r.branch })

/**
 * Changes whenever HEAD moves: git appends to logs/HEAD on every commit,
 * checkout, pull, reset or rebase. (HEAD itself only changes on a branch
 * switch; the branch's own file covers repos that keep no reflog.)
 */
function headStamp(r) {
  const gitdir = path.dirname(r.headFile)
  let stamp = ''
  let ref = ''
  try {
    stamp = fs.readFileSync(r.headFile, 'utf8').trim()
    ref = (/^ref:\s*(.+)$/.exec(stamp) || [])[1] || ''
  } catch {}
  for (const f of [path.join(gitdir, 'logs', 'HEAD'), ref && path.join(gitdir, ref)]) {
    if (!f) continue
    try {
      const st = fs.statSync(f)
      stamp += `|${st.mtimeMs}:${st.size}`
    } catch {
      stamp += '|'
    }
  }
  return stamp
}

function repoFor(dir) {
  if (!dir) return null
  if (dirRepo.has(dir)) return dirRepo.get(dir)
  let root = null
  for (let d = dir; ; d = path.dirname(d)) {
    const g = path.join(d, '.git')
    let st = null
    try {
      st = fs.statSync(g)
    } catch {}
    if (st) {
      let gitdir = g
      if (st.isFile()) {
        // submodule or worktree: .git is a file pointing elsewhere
        try {
          const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(g, 'utf8'))
          gitdir = m ? path.resolve(d, m[1].trim()) : null
        } catch {
          gitdir = null
        }
      }
      if (gitdir) {
        root = d
        if (!repos.has(d)) {
          const headFile = path.join(gitdir, 'HEAD')
          const r = { root: d, name: path.basename(d), headFile, branch: readBranch(headFile), stamp: '' }
          r.stamp = headStamp(r)
          repos.set(d, r)
          broadcast(2, 'repo', repoInfo(r))
        }
      }
      break
    }
    if (path.dirname(d) === d) break
  }
  dirRepo.set(dir, root)
  return root
}

/**
 * Is this repo a linked worktree (`git worktree add`)? Returns the root of
 * the repo it belongs to, or null. Its .git is a file pointing to
 * <main>/.git/worktrees/<name>.
 */
function worktreeOf(root) {
  const r = repos.get(root)
  if (!r) return null
  const gitdir = path.dirname(r.headFile)
  const common = path.dirname(path.dirname(gitdir))
  if (path.basename(path.dirname(gitdir)) !== 'worktrees' || path.basename(common) !== '.git') return null
  return path.dirname(common)
}

/** Detect branch switches and commits; occasionally look for new .git folders. */
let gitTick = 0
function checkRepos() {
  for (const r of repos.values()) {
    const branch = readBranch(r.headFile)
    if (branch !== r.branch) {
      r.branch = branch
      broadcast(2, 'repo', repoInfo(r))
    }
    const stamp = headStamp(r)
    if (stamp !== r.stamp) {
      r.stamp = stamp
      for (const fn of moved) {
        try {
          fn(r.root)
        } catch (e) {
          console.error('after a commit:', e.message)
        }
      }
    }
  }
  if (++gitTick % 15 === 0) dirRepo.clear()
}

module.exports = { repos, dirRepo, readBranch, repoInfo, repoFor, worktreeOf, checkRepos, onHeadMoved }
