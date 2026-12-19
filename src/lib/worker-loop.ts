// The judge worker's loops, with every side effect injected so they can be
// tested without a database, Piston or real timers. scripts/judge-worker.mts
// wires them to the real queue, judge and wake gate.

export interface LaneDeps {
  /** Claim the next queued submission id, or null when the queue is empty. */
  claim: () => Promise<string | null>
  /** Judge one claimed submission. Should handle its own logging. */
  judge: (submissionId: string) => Promise<void>
  /** What to do when the queue is empty: poll sleep, or wait on the wake gate. */
  idleWait: () => Promise<unknown>
  /** Called when a job was claimed, e.g. to rouse sibling lanes. */
  onJobClaimed?: () => void
  isStopping: () => boolean
  onClaimError: (err: unknown) => void
  onJudgeError: (submissionId: string, err: unknown) => void
  /** Pause after a failed claim so an outage does not become a hot loop. */
  errorBackoff: () => Promise<unknown>
}

/** One lane: claim a job, judge it, repeat; when the queue is dry, idle. */
export async function runLane(d: LaneDeps): Promise<void> {
  while (!d.isStopping()) {
    let submissionId: string | null
    try {
      submissionId = await d.claim()
    } catch (err) {
      d.onClaimError(err)
      await d.errorBackoff()
      continue
    }

    if (!submissionId) {
      await d.idleWait()
      continue
    }

    d.onJobClaimed?.()
    try {
      await d.judge(submissionId)
    } catch (err) {
      // One bad job must never take the lane down.
      d.onJudgeError(submissionId, err)
    }
  }
}

export interface SweeperDeps {
  /** Return abandoned RUNNING jobs to the queue. */
  sweep: () => Promise<void>
  idleWait: () => Promise<unknown>
  isStopping: () => boolean
  onError: (err: unknown) => void
}

/** Periodically reclaim jobs stranded by a worker that died mid-judge. */
export async function runSweeper(d: SweeperDeps): Promise<void> {
  while (!d.isStopping()) {
    try {
      await d.sweep()
    } catch (err) {
      d.onError(err)
    }
    if (d.isStopping()) break
    await d.idleWait()
  }
}
