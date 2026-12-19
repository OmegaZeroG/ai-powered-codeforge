// Standalone judge worker for the async submission pipeline.
//
// Run it as a third dev process, alongside `next dev` and the Piston container:
//
//   PowerShell:  npm run judge
//   bash:        npm run judge
//
// It pulls QUEUED submissions off the Postgres-backed queue (see
// src/lib/queue.ts) and judges them through Piston (src/lib/judge.ts),
// N at a time. Concurrency is the backpressure knob: the API can enqueue as
// fast as it likes, but only JUDGE_CONCURRENCY jobs ever hit Piston at once.
//
// Two idle modes:
//   - Polling (default, local dev): when the queue is empty, each lane checks
//     again every JUDGE_IDLE_MS. Simple, but it keeps the database awake.
//   - Wake-on-demand (production): set JUDGE_WAKE_PORT. The worker then opens a
//     loopback-only HTTP endpoint and stays silent when idle; the web app pings
//     POST /wake right after it enqueues a submission. A slow safety-net check
//     (JUDGE_FALLBACK_MS) covers a lost ping. A serverless database can then
//     sleep between submissions instead of being kept awake all day.
//
// dotenv must load before anything pulls in @/lib/prisma, which reads
// DATABASE_URL at import time.
import "dotenv/config"
import { claimNextJob, requeueStale, queuedCount } from "@/lib/queue"
import { judgeSubmission } from "@/lib/judge"
import { WakeGate } from "@/lib/wake-gate"
import { createWakeServer } from "@/lib/wake-server"
import { runLane, runSweeper } from "@/lib/worker-loop"

const CONCURRENCY = Math.max(1, Number(process.env.JUDGE_CONCURRENCY ?? "4"))
// How long a job may sit in RUNNING before it's assumed abandoned (worker
// killed mid-judge) and returned to the queue.
const STALE_MS = Number(process.env.JUDGE_STALE_MS ?? String(2 * 60_000))
// Polling mode: idle poll interval when the queue is empty.
const IDLE_MS = Number(process.env.JUDGE_IDLE_MS ?? "500")
// Wake-on-demand mode: loopback port for the wake endpoint (0/unset = off).
const WAKE_PORT = Number(process.env.JUDGE_WAKE_PORT ?? "0")
// Wake-on-demand mode: how often to check the queue anyway if no ping arrives.
// Each check wakes the database for a few minutes, so keep it long.
const FALLBACK_MS = Number(process.env.JUDGE_FALLBACK_MS ?? String(20 * 60_000))
const WAKE_MODE = WAKE_PORT > 0

// A stable-ish id so RUNNING rows show which worker/lane holds them.
const WORKER_ID = `${process.pid}`

let shuttingDown = false
const gate = new WakeGate()

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const idleWait = WAKE_MODE ? () => gate.wait(FALLBACK_MS) : () => sleep(IDLE_MS)

// Judge one claimed submission and log the outcome. judgeSubmission already
// persists ERROR/REQUEUED state, so this only reports.
async function judgeOne(laneId: number, submissionId: string): Promise<void> {
  const startedAt = Date.now()
  const outcome = await judgeSubmission(submissionId)
  const ms = Date.now() - startedAt
  if (outcome.status === "DONE") {
    console.log(`[lane ${laneId}] ${submissionId} -> ${outcome.verdict} (${ms}ms)`)
  } else if (outcome.status === "REQUEUED") {
    console.warn(
      `[lane ${laneId}] ${submissionId} requeued (attempt ${outcome.attempts}): ${outcome.error}`
    )
  } else {
    console.error(`[lane ${laneId}] ${submissionId} ERROR: ${outcome.error}`)
  }
}

function lane(laneId: number): Promise<void> {
  return runLane({
    claim: () => claimNextJob(`${WORKER_ID}:${laneId}`),
    judge: (id) => judgeOne(laneId, id),
    idleWait,
    // A claimed job may mean more are queued: rouse the sleeping lanes so they
    // pick up the rest in parallel. (Polling mode has no sleepers to rouse.)
    onJobClaimed: WAKE_MODE ? () => gate.wake() : undefined,
    isStopping: () => shuttingDown,
    onClaimError: (err) => console.error(`[lane ${laneId}] claim failed:`, err),
    onJudgeError: (id, err) =>
      console.error(`[lane ${laneId}] unexpected failure on ${id}:`, err),
    errorBackoff: () => sleep(Math.max(IDLE_MS, 1000)),
  })
}

// Reclaim jobs stuck in RUNNING from a worker that died. Polling mode sweeps
// on a timer; wake mode sweeps at startup and whenever the lanes wake (the
// database is awake then anyway), so the sweeper never keeps it awake itself.
function sweeper(): Promise<void> {
  return runSweeper({
    sweep: async () => {
      const n = await requeueStale(STALE_MS)
      if (n > 0) console.warn(`[sweeper] requeued ${n} stale RUNNING job(s)`)
    },
    idleWait: WAKE_MODE ? () => gate.wait(FALLBACK_MS) : () => sleep(STALE_MS),
    isStopping: () => shuttingDown,
    onError: (err) => console.error("[sweeper] failed:", err),
  })
}

async function main(): Promise<void> {
  console.log(
    `judge worker ${WORKER_ID} starting: concurrency=${CONCURRENCY}, staleMs=${STALE_MS}, ` +
      (WAKE_MODE
        ? `mode=wake-on-demand (port ${WAKE_PORT}, safety check every ${Math.round(FALLBACK_MS / 60_000)} min)`
        : `mode=polling (every ${IDLE_MS}ms)`)
  )
  try {
    const pending = await queuedCount()
    if (pending > 0) console.log(`${pending} job(s) already queued`)
  } catch {
    // Non-fatal: just an informational count at boot.
  }

  const wakeServer = WAKE_MODE ? createWakeServer(gate) : null
  if (wakeServer) {
    wakeServer.on("error", (err) => {
      // A busy port must not silently leave the worker deaf to wake-ups.
      console.error(`wake endpoint failed on port ${WAKE_PORT}:`, err)
      process.exit(1)
    })
    wakeServer.listen(WAKE_PORT, "127.0.0.1", () =>
      console.log(`wake endpoint listening on 127.0.0.1:${WAKE_PORT}`)
    )
  }

  const stop = (sig: string) => {
    if (shuttingDown) return
    shuttingDown = true
    console.log(`\n${sig} received -- draining, finishing in-flight jobs...`)
    // Release lanes that are waiting on the gate so they notice and exit.
    gate.wake()
    wakeServer?.close()
  }
  process.on("SIGINT", () => stop("SIGINT"))
  process.on("SIGTERM", () => stop("SIGTERM"))

  const lanes = Array.from({ length: CONCURRENCY }, (_, i) => lane(i))
  await Promise.all([...lanes, sweeper()])
  console.log("judge worker stopped.")
  process.exit(0)
}

main().catch((err) => {
  console.error("judge worker crashed:", err)
  process.exit(1)
})
