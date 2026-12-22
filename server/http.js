'use strict'
// HTTP server: the page, its files, the live connection and a few small endpoints.

const fs = require('fs')
const path = require('path')
const http = require('http')
const { PUBLIC } = require('./config')
const { clients } = require('./bus')
const os = require('os')
const { sessions, snapshotV2, snapshotV1 } = require('./sessions')
const { broadcast } = require('./bus')
const { sessionList, listSessionFiles, pinned, scan } = require('./claude')
const { refreshUpdate, updateInfo } = require('./update')
const { statusReport } = require('./status')
const { addFolder, removeFolder, checkFolder, pickFolder } = require('./folders')
const { getPrefs, setPrefs } = require('./prefs')

/**
 * Only answer requests addressed to this machine by name or IP. A web page
 * that points its own domain at 127.0.0.1 ("DNS rebinding") counts as the
 * same origin as we do – but its requests still carry its domain in Host.
 */
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])
function localHost(req) {
  const host = String(req.headers.host || '')
    .replace(/:\d+$/, '')
    .toLowerCase()
  return LOCAL_HOSTS.has(host)
}

const json = (res, code, data) =>
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(data))

/**
 * Endpoints that change something only take POST with our own header. A web
 * page elsewhere can't send that header to 127.0.0.1 without a CORS preflight,
 * which we never allow – so only our own page can add or remove folders.
 */
const ours = req => req.method === 'POST' && req.headers['x-watch'] === '1'

function readBody(req) {
  return new Promise(resolve => {
    let body = ''
    req.on('data', c => {
      body += c
      if (body.length > 1024 * 1024) req.destroy()
    })
    req.on('end', () => {
      try {
        resolve(JSON.parse(body || '{}'))
      } catch {
        resolve({})
      }
    })
  })
}

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
}

const server = http.createServer((req, res) => {
  if (!localHost(req)) return json(res, 403, { ok: false, error: 'Not allowed.' })
  const url = new URL(req.url, 'http://localhost')

  if (url.pathname === '/whc') {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"app":"watch-em-code","alias":"watch-him-code"}')
    return
  }

  if (url.pathname === '/sessions') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(sessionList()))
    return
  }

  // What the page remembers (see prefs.js). Read as a script the page loads
  // before its own, so it is there from the first line; written by the page.
  if (url.pathname === '/prefs.js') {
    res
      .writeHead(200, { 'Content-Type': TYPES['.js'], 'Cache-Control': 'no-store' })
      .end(`window.WHC_PREFS = ${JSON.stringify(getPrefs()).replace(/[\u2028\u2029<]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))}\n`)
    return
  }
  if (url.pathname === '/prefs') {
    if (!ours(req)) return json(res, 403, { ok: false, error: 'Not allowed.' })
    readBody(req).then(body => json(res, 200, { ok: setPrefs(body) }))
    return
  }

  // Watched folders: add (path), remove (id), or let the system's dialog pick one.
  if (url.pathname === '/folders/add' || url.pathname === '/folders/remove' || url.pathname === '/folders/pick') {
    if (!ours(req)) return json(res, 403, { ok: false, error: 'Not allowed.' })
    readBody(req)
      .then(async body => {
        if (url.pathname === '/folders/pick') return json(res, 200, { ok: true, path: await pickFolder() })
        if (url.pathname === '/folders/remove') return json(res, 200, { ok: removeFolder(String(body.id || '')) })
        const dir = typeof body.path === 'string' ? body.path.trim().replace(/^~(?=$|[\\/])/, os.homedir()) : ''
        const error = checkFolder(dir)
        if (error) return json(res, 400, { ok: false, error })
        json(res, 200, { ok: true, id: addFolder(dir).id })
      })
      .catch(e => json(res, 500, { ok: false, error: e.message }))
    return
  }

  // Open (pin) or close (unpin) session tabs: { ids: [...] }. Ids are checked
  // against the logs on disk; the ones that don't exist (any more) come back
  // as `missing`, so the page can forget them.
  if (url.pathname === '/open' || url.pathname === '/close') {
    if (!ours(req)) return json(res, 403, { ok: false, error: 'Not allowed.' })
    readBody(req).then(body => {
      const ids = (Array.isArray(body.ids) ? body.ids : []).filter(id => typeof id === 'string').slice(0, 500)
      const logs = new Set(listSessionFiles().map(f => f.id))
      const missing = []
      for (const id of ids) {
        // Folder tabs are always watched while they exist – nothing to pin.
        if (sessions.has(id) && sessions.get(id).kind === 'folder') continue
        if (!logs.has(id)) missing.push(id)
        else if (url.pathname === '/open') pinned.add(id)
        else pinned.delete(id)
      }
      scan()
      json(res, 200, { ok: true, missing })
    })
    return
  }

  // "Check now" in the settings: ask GitHub right away (at most every 10 s)
  if (url.pathname === '/check-update') {
    const run = refreshUpdate()
    run.then(() => res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(updateInfo())))
    return
  }

  if (url.pathname === '/status') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(statusReport()))
    return
  }

  if (url.pathname === '/events') {
    const v = url.searchParams.get('v') === '2' ? 2 : 1
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    })
    res.write(`event: reset\ndata: ${JSON.stringify(v === 2 ? snapshotV2() : snapshotV1())}\n\n`)
    const client = { res, v }
    clients.add(client)
    req.on('close', () => clients.delete(client))
    return
  }

  // Frozen views live as subfolders in public/ (e.g. /base/).
  if (/^\/[\w-]+$/.test(url.pathname) && fs.existsSync(path.join(PUBLIC, url.pathname, 'index.html'))) {
    res.writeHead(301, { Location: url.pathname + '/' }).end()
    return
  }
  let name = url.pathname.slice(1)
  if (name === '' || name.endsWith('/')) name += 'index.html'
  const file = path.join(PUBLIC, path.normalize(name))
  if (!file.startsWith(PUBLIC + path.sep)) {
    res.writeHead(403).end()
    return
  }
  fs.readFile(file, (err, body) => {
    if (err) {
      res.writeHead(404).end('Not found')
      return
    }
    res.writeHead(200, {
      'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    })
    res.end(body)
  })
})

// Keeps the connections open.
setInterval(() => broadcast(0, '', null), 20000).unref()

module.exports = { server }
