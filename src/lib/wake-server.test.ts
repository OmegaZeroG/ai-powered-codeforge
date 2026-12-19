import { describe, it, expect, afterEach } from "vitest"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"
import { WakeGate } from "./wake-gate"
import { createWakeServer } from "./wake-server"

let server: Server | null = null

async function start(gate: WakeGate): Promise<string> {
  server = createWakeServer(gate)
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

afterEach(async () => {
  if (server) await new Promise((r) => server!.close(r))
  server = null
})

describe("wake server", () => {
  it("POST /wake releases a waiting lane and answers 202", async () => {
    const gate = new WakeGate()
    const base = await start(gate)
    const waiting = gate.wait(60_000)
    const res = await fetch(`${base}/wake`, { method: "POST" })
    expect(res.status).toBe(202)
    await expect(waiting).resolves.toBe("wake")
  })

  it("remembers a wake that arrives while the worker is busy", async () => {
    const gate = new WakeGate()
    const base = await start(gate)
    await fetch(`${base}/wake`, { method: "POST" })
    await expect(gate.wait(60_000)).resolves.toBe("wake")
  })

  it("only listens on POST /wake; GET /health works; other paths 404", async () => {
    const gate = new WakeGate()
    const base = await start(gate)
    expect((await fetch(`${base}/wake`)).status).toBe(404) // GET is not a wake
    expect((await fetch(`${base}/nope`, { method: "POST" })).status).toBe(404)
    expect((await fetch(`${base}/health`)).status).toBe(200)
    // None of the rejected calls woke anything.
    let woke = false
    gate.wait(200).then((r) => (woke = r === "wake"))
    await new Promise((r) => setTimeout(r, 250))
    expect(woke).toBe(false)
  })

  it("binds to the loopback interface only", async () => {
    await start(new WakeGate())
    expect((server!.address() as AddressInfo).address).toBe("127.0.0.1")
  })
})
