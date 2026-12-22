'use strict'
// Live connections to the page (Server-Sent Events) and broadcasting to them.

const clients = new Set() // { res, v }

/** Send an event to every page of protocol version `v` (0 with no event: a keep-alive to all). */
function broadcast(v, event, data) {
  const msg = event ? `event: ${event}\ndata: ${JSON.stringify(data)}\n\n` : ': ping\n\n'
  for (const c of clients) {
    if (v && c.v !== v) continue
    try {
      c.res.write(msg)
    } catch {
      clients.delete(c) // the page is gone
    }
  }
}

module.exports = { clients, broadcast }
