// Tell the judge worker there is work. Called from the web app right after a
// submission is enqueued, so the worker (which sleeps when idle, letting the
// database sleep too) wakes up immediately instead of waiting for its slow
// safety-net check.
//
// Entirely optional and failure-tolerant: with JUDGE_WAKE_URL unset (local
// dev, where the worker simply polls) it does nothing, and a failed ping is
// only logged. The submission is already safely queued either way.
const ATTEMPTS = 2
const TIMEOUT_MS = 2500

export async function pingJudgeWorker(): Promise<boolean> {
  const url = process.env.JUDGE_WAKE_URL
  if (!url) return false
  // Same shared key the Piston proxy on the VM already requires.
  const key = process.env.PISTON_API_KEY

  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: key ? { "X-API-Key": key } : {},
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      if (res.ok) return true
      console.warn(`[judge-wake] attempt ${attempt}: HTTP ${res.status}`)
    } catch (err) {
      console.warn(
        `[judge-wake] attempt ${attempt} failed:`,
        err instanceof Error ? err.message : err
      )
    }
  }
  return false
}
