import { readdirSync, readFileSync } from 'fs'
import { notify, adminLink } from './discord-notify'
import { isLichUid, liveLichUids, sandboxDecision } from './lib/lich-sandbox'

// ── Security watch ──────────────────────────────────────────────────────────────
// App-level detection for the things a PaaS can't see from outside: bursts of failed
// credentials, Lich processes nobody owns any more, and a Lich that dies on every
// launch. Each alert goes to the operator's Discord channel (rate-limited per kind,
// so a sustained attack is one message an hour, not a flood) and into a short list
// /admin shows.
//
// The one thing it ACTS on is an orphaned Lich: a process running as a sandbox uid
// whose account has no live Lich session. That's either teardown that failed or a
// script that detached itself to outlive the session. Either way nobody is using it,
// so it's reported, and killed if it's still there on the next sweep.

export type AuthKind = 'admin' | 'login' | 'sync' | 'gateway'

export interface SecurityEvent { at: number; kind: string; message: string }

const WINDOW_MS = 15 * 60_000
const COOLDOWN_MS = 60 * 60_000
const MAX_EVENTS = 50

// Admin credentials get the tightest limit: there's one operator, who doesn't fumble
// the password five times in fifteen minutes.
const PER_IP: Record<AuthKind, number> = { admin: 5, login: 20, sync: 20, gateway: 30 }
const GLOBAL: Record<AuthKind, number> = { admin: 20, login: 100, sync: 100, gateway: 150 }

const LABEL: Record<AuthKind, string> = {
  admin: 'admin sign-in', login: 'account sign-in', sync: 'GitHub sync token', gateway: 'server token',
}

const failures = new Map<string, number[]>()   // `${kind}|${ip}` and `${kind}|*`
const lastAlert = new Map<string, number>()
const events: SecurityEvent[] = []

let send: (msg: string) => void = notify

/** Tests: capture alerts instead of posting them. */
export function _setNotifier(fn: (msg: string) => void): void { send = fn }
export function _resetSecurityWatch(): void {
  failures.clear(); lastAlert.clear(); events.length = 0; lichFails.clear(); suspects.clear()
}

function record(kind: string, message: string, now: number): void {
  events.unshift({ at: now, kind, message })
  if (events.length > MAX_EVENTS) events.length = MAX_EVENTS
}

/** Post an alert unless the same key alerted within the cooldown. */
function alert(key: string, kind: string, message: string, now: number): boolean {
  record(kind, message, now)
  const last = lastAlert.get(key)
  if (last !== undefined && now - last < COOLDOWN_MS) return false
  lastAlert.set(key, now)
  send(`🛡️ **Security:** ${message} · ${adminLink('details')}`)
  return true
}

function bump(key: string, now: number): number {
  const recent = (failures.get(key) ?? []).filter(t => now - t < WINDOW_MS)
  recent.push(now)
  failures.set(key, recent)
  return recent.length
}

/** Count one failed credential. Alerts the first time an address (or everyone
 *  together) crosses the limit for that kind within fifteen minutes. */
export function recordAuthFailure(kind: AuthKind, ip: string, now = Date.now()): void {
  const mine = bump(`${kind}|${ip}`, now)
  const all = bump(`${kind}|*`, now)
  if (mine === PER_IP[kind]) {
    alert(`auth|${kind}|${ip}`, 'auth', `${mine} failed ${LABEL[kind]} attempts from ${ip} in 15 min.`, now)
  } else if (all === GLOBAL[kind]) {
    alert(`auth|${kind}|*`, 'auth', `${all} failed ${LABEL[kind]} attempts in 15 min, from several addresses.`, now)
  }
  if (failures.size > 5000) {   // forget idle addresses so the map can't grow without bound
    for (const [k, ts] of failures) if (!ts.some(t => now - t < WINDOW_MS)) failures.delete(k)
  }
}

// ── Lich that won't stay up ─────────────────────────────────────────────────────

const LICH_FAIL_LIMIT = 3
const LICH_FAIL_WINDOW_MS = 10 * 60_000
const lichFails = new Map<string, number[]>()

/** One Lich launch that ended in an error. Three for the same account inside ten
 *  minutes is worth a look: a broken setup, or something in it that isn't theirs. */
export function recordLichFailure(who: string, reason: string, now = Date.now()): void {
  const recent = (lichFails.get(who) ?? []).filter(t => now - t < LICH_FAIL_WINDOW_MS)
  recent.push(now)
  lichFails.set(who, recent)
  if (recent.length === LICH_FAIL_LIMIT) {
    alert(`lich|${who}`, 'lich', `Lich failed ${recent.length} times in 10 min for ${who} (last: ${reason.slice(0, 160)}).`, now)
  }
}

// ── Orphaned Lich processes ─────────────────────────────────────────────────────

export interface ProcInfo { pid: number; uid: number; name: string }

/** Linux: every process with its real uid and command name, from /proc. */
export function listProcesses(): ProcInfo[] {
  const out: ProcInfo[] = []
  let names: string[] = []
  try { names = readdirSync('/proc') } catch { return out }
  for (const n of names) {
    if (!/^\d+$/.test(n)) continue
    try {
      const status = readFileSync(`/proc/${n}/status`, 'utf8')
      const uid = Number(/^Uid:\s+(\d+)/m.exec(status)?.[1])
      const name = /^Name:\s+(.*)$/m.exec(status)?.[1]?.trim() ?? '?'
      if (Number.isFinite(uid)) out.push({ pid: Number(n), uid, name })
    } catch { /* exited while we looked */ }
  }
  return out
}

const suspects = new Set<number>()

/**
 * One sweep's decision. A sandbox-uid process whose uid has no live Lich is an
 * orphan. Seen once → reported and remembered. Still there on the next sweep → kill.
 * The two-sweep wait keeps a Lich that is mid-teardown from being "caught".
 */
export function judgeOrphans(
  procs: ProcInfo[], live: ReadonlySet<number>, prev: ReadonlySet<number>,
): { fresh: ProcInfo[]; kill: ProcInfo[]; suspects: Set<number> } {
  const fresh: ProcInfo[] = [], kill: ProcInfo[] = []
  const next = new Set<number>()
  for (const p of procs) {
    if (!isLichUid(p.uid) || live.has(p.uid)) continue
    if (prev.has(p.pid)) kill.push(p)
    else { fresh.push(p); next.add(p.pid) }
  }
  return { fresh, kill, suspects: next }
}

export function sweepOrphans(now = Date.now()): void {
  if (!sandboxDecision().enabled) return
  const r = judgeOrphans(listProcesses(), liveLichUids(), suspects)
  suspects.clear()
  for (const pid of r.suspects) suspects.add(pid)
  for (const p of r.kill) {
    try { process.kill(p.pid, 'SIGKILL') } catch { /* already gone */ }
  }
  if (r.kill.length) {
    const list = r.kill.slice(0, 5).map(p => `${p.name} (pid ${p.pid}, uid ${p.uid})`).join(', ')
    alert('orphan|kill', 'orphan', `Killed ${r.kill.length} orphaned Lich process(es): ${list}.`, now)
  } else if (r.fresh.length) {
    const list = r.fresh.slice(0, 5).map(p => `${p.name} (pid ${p.pid}, uid ${p.uid})`).join(', ')
    record('orphan', `${r.fresh.length} Lich process(es) with no session: ${list}. Killing on the next sweep if still there.`, now)
  }
}

let sweepTimer: ReturnType<typeof setInterval> | null = null

export function startSecurityWatch(intervalMs = 5 * 60_000): void {
  if (sweepTimer || !sandboxDecision().enabled) return
  sweepTimer = setInterval(() => sweepOrphans(), intervalMs)
  sweepTimer.unref?.()
}

export function stopSecurityWatch(): void {
  if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = null }
}

/** Record something found at boot (e.g. the data-dir sweep failing on a path). */
export function reportSecurityProblem(message: string, now = Date.now()): void {
  alert(`boot|${message.slice(0, 60)}`, 'boot', message, now)
}

export function securityStatus(extra: Record<string, unknown> = {}): Record<string, unknown> {
  const d = sandboxDecision()
  return { isolation: d.enabled, isolationReason: d.reason, events: events.slice(0, 20), ...extra }
}
