// A "wake-up gate" for the judge worker.
//
// Why it exists: the worker used to poll the database every few hundred
// milliseconds while idle. On a serverless Postgres (Neon) that means the
// database never goes to sleep, and its compute-hour allowance is used up
// around the clock. Instead, an idle lane now waits on this gate and only
// touches the database when
//   - wake() is called (the web app pings the worker right after enqueueing a
//     submission), or
//   - a slow safety-net timeout fires (covers a lost ping).
//
// A wake() that arrives while every lane is busy is remembered, so a
// submission enqueued mid-judge is never missed.

export type WakeReason = "wake" | "timeout"

export class WakeGate {
  private waiters = new Set<(reason: WakeReason) => void>()
  private pending = false

  /** Release every waiting lane, or remember the wake for the next waiter. */
  wake(): void {
    if (this.waiters.size === 0) {
      this.pending = true
      return
    }
    for (const release of [...this.waiters]) release("wake")
  }

  /** Resolve on the next wake(), or after `timeoutMs`, whichever is first. */
  wait(timeoutMs: number): Promise<WakeReason> {
    if (this.pending) {
      this.pending = false
      return Promise.resolve("wake")
    }
    return new Promise<WakeReason>((resolve) => {
      const release = (reason: WakeReason) => {
        clearTimeout(timer)
        this.waiters.delete(release)
        resolve(reason)
      }
      const timer = setTimeout(() => release("timeout"), timeoutMs)
      this.waiters.add(release)
    })
  }
}
