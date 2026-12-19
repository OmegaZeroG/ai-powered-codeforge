import http from "node:http"
import type { WakeGate } from "@/lib/wake-gate"

// A tiny HTTP endpoint the judge worker listens on so the web app can say
// "there is a new submission" the moment it is enqueued.
//
//   POST /wake    -> wakes the idle lanes; answers 202
//   GET  /health  -> 200 (for a quick manual check)
//
// It binds to the loopback interface only. On the VM, nginx is the one public
// door and it already requires the shared API key before forwarding here
// (see deploy/piston-nginx.conf), so this server needs no auth of its own and
// is never reachable directly from the internet.
export function createWakeServer(gate: WakeGate): http.Server {
  return http.createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0]
    if (req.method === "POST" && path === "/wake") {
      gate.wake()
      res.writeHead(202, { "Content-Type": "application/json" })
      res.end('{"ok":true}')
      return
    }
    if (req.method === "GET" && path === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end('{"ok":true}')
      return
    }
    res.writeHead(404)
    res.end()
  })
}
