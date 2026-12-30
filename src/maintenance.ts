import { importPKCS8, SignJWT } from "jose"
import type { Env } from "./types"

const hour = 3_600_000
const workflows = ["backup.yml", "metadata.yml"] as const

type App = { appId: string; installationId: string; privateKey: string; repository: string }
type Run = { status: string; conclusion: string | null; updated_at: string }

async function github(path: string, token: string, method = "GET", body?: unknown) {
  const response = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "user-agent": "seadex-maintenance",
      "content-type": "application/json"
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
    // workerd supports manual redirects. Reject 3xx below before sending credentials elsewhere.
    redirect: "manual"
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`GitHub ${method} ${path} returned ${response.status}`)
  }
  return response
}

async function installationToken(app: App) {
  const key = await importPKCS8(app.privateKey, "RS256")
  const now = Math.floor(Date.now() / 1000)
  const jwt = await new SignJWT({}).setProtectedHeader({ alg: "RS256" })
    .setIssuer(String(app.appId)).setIssuedAt(now - 60).setExpirationTime(now + 540).sign(key)
  const response = await github(`/app/installations/${app.installationId}/access_tokens`, jwt, "POST", {
    repositories: [app.repository.split("/")[1]], permissions: { actions: "write" }
  })
  const { token } = await response.json<{ token: string }>()
  if (!token) throw new Error("Missing GitHub installation token")
  return token
}

export async function checkWorkflow(db: D1Database, path: string, token: string): Promise<number> {
  const { state } = await (await github(path, token)).json<{ state: string }>()
  if (state === "disabled_inactivity") {
    await (await github(path + "/enable", token, "PUT")).body?.cancel()
  } else if (state !== "active") {
    throw new Error(`Workflow ${path} is ${state}`)
  }
  const response = await github(path + "/runs?branch=main&per_page=30", token)
  const { workflow_runs: runs } = await response.json<{ workflow_runs: Run[] }>()
  const success = runs.find(run => run.conclusion === "success")
  const lastSuccess = success ? Date.parse(success.updated_at) : 0
  const now = Date.now()
  if (runs.some(run => run.status !== "completed")) return lastSuccess
  const failures = success ? runs.indexOf(success) : runs.length
  const cooldown = failures ? Math.min(6, 2 ** (failures - 1)) : 30
  if (runs.length && now - Date.parse(runs[0].updated_at) < cooldown * hour) return lastSuccess

  // Periodic ticks can be delivered twice. Claim a bounded lease before making
  // the external request, including when the previous dispatch reply was lost.
  const claimed = await db.prepare(
    `INSERT INTO sync_state(name, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at
     WHERE sync_state.updated_at < ?`
  ).bind("dispatch:" + path, String(now), new Date(now).toISOString(), new Date(now - hour).toISOString()).run()
  if (claimed.meta.changes) {
    await (await github(path + "/dispatches", token, "POST", { ref: "main" })).body?.cancel()
  }
  return lastSuccess
}

export async function maintain(env: Env): Promise<void> {
  const cutoff = new Date(Date.now() - 24 * hour).toISOString()
  await env.DB.prepare(
    `DELETE FROM telegram_update_dedupe WHERE update_id IN (
       SELECT update_id FROM telegram_update_dedupe WHERE updated_at < ? ORDER BY updated_at LIMIT 2000
     )`
  ).bind(cutoff).run()
  if (!env.MAINTENANCE_APP) return
  let app: App
  try {
    app = JSON.parse(env.MAINTENANCE_APP) as App
  } catch {
    throw new Error("Invalid maintenance app JSON")
  }
  if (!/^[\w.-]+\/[\w.-]+$/.test(app.repository) || !/^\d+$/.test(app.installationId)) {
    throw new Error("Invalid maintenance app configuration")
  }
  const token = await installationToken(app)
  const results = await Promise.allSettled(workflows.map(async workflow => {
    const path = `/repos/${app.repository}/actions/workflows/${workflow}`
    const success = await checkWorkflow(env.DB, path, token)
    // value tracks the job, updated_at tracks the hourly check even when the job hasn't changed.
    return env.DB.prepare(
      `INSERT INTO sync_state(name, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`
    ).bind(workflow, String(success), new Date().toISOString())
  }))
  const updates = results.filter(result => result.status === "fulfilled").map(result => result.value)
  if (updates.length) await env.DB.batch(updates)
  const errors = results.filter(result => result.status === "rejected")
  if (errors.length) throw new AggregateError(errors.map(result => result.reason), "Workflow checks failed")
}

export async function readiness(env: Env) {
  const { results } = await env.DB.prepare(
    "SELECT name, value, updated_at FROM sync_state WHERE name IN ('sync_heartbeat', 'backup.yml', 'metadata.yml')"
  ).all<{ name: string; value: string; updated_at: string }>()
  const rows = new Map(results.map(row => [row.name, row]))
  const now = Date.now()
  const fresh = (time: number, maxAge: number) => {
    const age = now - time
    return age >= 0 && age <= maxAge
  }
  const sync = fresh(Number(rows.get("sync_heartbeat")?.value), hour / 2)
  const jobs = env.MAINTENANCE_APP ? workflows.every(job => fresh(Number(rows.get(job)?.value), 48 * hour)) : null
  const maintenance = env.MAINTENANCE_APP
    ? workflows.every(job => fresh(Date.parse(rows.get(job)?.updated_at ?? ""), 2.5 * hour))
    : null
  return { ok: sync && jobs !== false && maintenance !== false, sync, jobs, maintenance }
}
