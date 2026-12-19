import { describe, it, expect, vi } from "vitest"
import { WakeGate } from "./wake-gate"
import { runLane, runSweeper, type LaneDeps } from "./worker-loop"

const tick = () => new Promise((r) => setTimeout(r, 0))

function makeLane(overrides: Partial<LaneDeps> = {}) {
  let stopping = false
  const claim = vi.fn<() => Promise<string | null>>()
  const judge = vi.fn<(id: string) => Promise<void>>(async () => {})
  const deps: LaneDeps = {
    claim,
    judge,
    idleWait: () => new Promise(() => {}), // never returns unless overridden
    isStopping: () => stopping,
    onClaimError: vi.fn(),
    onJudgeError: vi.fn(),
    errorBackoff: async () => {},
    ...overrides,
  }
  return { deps, claim, judge, stop: () => (stopping = true) }
}

describe("runLane", () => {
  it("judges a claimed job, then claims again", async () => {
    const gate = new WakeGate()
    const t = makeLane({ idleWait: () => gate.wait(60_000) })
    t.claim.mockResolvedValueOnce("a").mockResolvedValueOnce("b").mockResolvedValue(null)
    const done = runLane(t.deps)
    await tick()
    expect(t.judge.mock.calls.map((c) => c[0])).toEqual(["a", "b"])
    t.stop()
    gate.wake()
    await done
  })

  it("asks the database NOTHING more while the queue is empty and nobody wakes it", async () => {
    const gate = new WakeGate()
    const t = makeLane({ idleWait: () => gate.wait(60_000) })
    t.claim.mockResolvedValue(null)
    const done = runLane(t.deps)
    await tick()
    await tick()
    // One claim at start finds nothing; after that the lane sleeps silently.
    expect(t.claim).toHaveBeenCalledTimes(1)
    t.stop()
    gate.wake()
    await done
  })

  it("claims again as soon as it is woken", async () => {
    const gate = new WakeGate()
    const t = makeLane({ idleWait: () => gate.wait(60_000) })
    t.claim.mockResolvedValueOnce(null).mockResolvedValueOnce("new").mockResolvedValue(null)
    const done = runLane(t.deps)
    await tick()
    expect(t.judge).not.toHaveBeenCalled()
    gate.wake() // the web app pinged: a submission was enqueued
    await tick()
    expect(t.judge).toHaveBeenCalledWith("new")
    t.stop()
    gate.wake()
    await done
  })

  it("rouses sibling lanes after claiming a job", async () => {
    const onJobClaimed = vi.fn()
    const t = makeLane({ onJobClaimed, idleWait: async () => { t.stop() } })
    t.claim.mockResolvedValueOnce("a").mockResolvedValue(null)
    await runLane(t.deps)
    expect(onJobClaimed).toHaveBeenCalledTimes(1)
  })

  it("survives a failed claim and a failed judge", async () => {
    const t = makeLane({ idleWait: async () => { t.stop() } })
    t.claim
      .mockRejectedValueOnce(new Error("db down"))
      .mockResolvedValueOnce("bad")
      .mockResolvedValue(null)
    t.judge.mockRejectedValueOnce(new Error("boom"))
    await runLane(t.deps)
    expect(t.deps.onClaimError).toHaveBeenCalledTimes(1)
    expect(t.deps.onJudgeError).toHaveBeenCalledWith("bad", expect.any(Error))
  })

  it("exits promptly on shutdown even while sleeping on the gate", async () => {
    const gate = new WakeGate()
    const t = makeLane({ idleWait: () => gate.wait(60 * 60_000) })
    t.claim.mockResolvedValue(null)
    const done = runLane(t.deps)
    await tick()
    t.stop()
    gate.wake() // what the SIGTERM handler does
    await expect(done).resolves.toBeUndefined()
  })
})

describe("runSweeper", () => {
  it("sweeps at start, then only when released", async () => {
    const gate = new WakeGate()
    let stopping = false
    const sweep = vi.fn(async () => {})
    const done = runSweeper({
      sweep,
      idleWait: () => gate.wait(60_000),
      isStopping: () => stopping,
      onError: vi.fn(),
    })
    await tick()
    expect(sweep).toHaveBeenCalledTimes(1)
    await tick()
    expect(sweep).toHaveBeenCalledTimes(1) // no polling while idle
    gate.wake()
    await tick()
    expect(sweep).toHaveBeenCalledTimes(2)
    stopping = true
    gate.wake()
    await done
  })

  it("keeps going after a failed sweep", async () => {
    let stopping = false
    const onError = vi.fn()
    const sweep = vi.fn(async () => {
      throw new Error("db down")
    })
    await runSweeper({
      sweep,
      idleWait: async () => {
        stopping = true
      },
      isStopping: () => stopping,
      onError,
    })
    expect(onError).toHaveBeenCalledTimes(1)
  })
})
