import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { WakeGate } from "./wake-gate"

describe("WakeGate", () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it("releases a waiter when woken", async () => {
    const gate = new WakeGate()
    const p = gate.wait(60_000)
    gate.wake()
    await expect(p).resolves.toBe("wake")
  })

  it("releases every waiting lane on one wake", async () => {
    const gate = new WakeGate()
    const a = gate.wait(60_000)
    const b = gate.wait(60_000)
    gate.wake()
    await expect(Promise.all([a, b])).resolves.toEqual(["wake", "wake"])
  })

  it("times out when nobody wakes it", async () => {
    const gate = new WakeGate()
    const p = gate.wait(1_000)
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(p).resolves.toBe("timeout")
  })

  it("does not fire early", async () => {
    const gate = new WakeGate()
    let settled = false
    gate.wait(1_000).then(() => (settled = true))
    await vi.advanceTimersByTimeAsync(999)
    expect(settled).toBe(false)
  })

  it("remembers a wake that arrives while no lane is waiting", async () => {
    const gate = new WakeGate()
    gate.wake() // every lane is busy judging
    await expect(gate.wait(60_000)).resolves.toBe("wake") // next idle lane sees it
    // ...and only once: the following wait really waits.
    let settled = false
    gate.wait(5_000).then(() => (settled = true))
    await vi.advanceTimersByTimeAsync(1_000)
    expect(settled).toBe(false)
  })

  it("leaves no timers behind after a wake", async () => {
    const gate = new WakeGate()
    const p = gate.wait(60_000)
    gate.wake()
    await p
    expect(vi.getTimerCount()).toBe(0)
  })
})
