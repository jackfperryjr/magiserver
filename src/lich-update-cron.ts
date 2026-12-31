import { notify, adminLink, when } from './discord-notify'
import { EventEmitter } from 'events'
import { join } from 'path'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { resolveGitHubAuth, dispatchWorkflow, githubRequest, type GitHubAuth } from './lib/github-app'
import { nextAfter, parseHHMM } from './lib/zoned-clock'

// ── Scheduled merges (Lich bumps and feature sets) ──────────────────────────────
// A merge to this repo redeploys the server, which restarts it and drops every
// connected game session. So merges happen on a schedule the players are told
// about, and this server owns that schedule:
//
//   10:00 Central  dispatch lich-update-check.yml. On a new Lich release it builds
//                  the image, smoke-starts Lich, and only then opens a PR labelled
//                  `lich-update`.
//   every 5 min    look for open PRs labelled `lich-update` (this repo) or
//                  `scheduled-merge` (any watched repo — feature sets here, and the
//                  Lantern PRs that depend on them). The first sighting of each fixes
//                  its merge time (see SLOTS below). A slot touching this repo goes
//                  on the /maintenance feed, which the web app turns into a
//                  countdown banner.
//   02:00 Central  merge everything due, through the GitHub API with the App's
//                  token. Railway deploys on merge; the restart follows.
//
// 02:00 because the daily rewards run is at 03:00: an hour is plenty for a deploy
// to finish, so the two never meet.
//
// SLOTS: the notice period is about the restart, so only a server deployment needs
// one. A PR to this repo takes the first 02:00 at least MIN_NOTICE hours away,
// unless a deployment is already scheduled for the next 02:00: then it rides that
// one, however close it is. The restart is already announced, so later PRs don't
// need their own notice. A PR to any other repo restarts nothing and takes the next
// 02:00 outright.
//
// PAIRED PRs: a PR whose body says `Merges with: owner/repo#N` (or `#N` for the same
// repo) is merged in the SAME slot as that PR, or not at all. A Lantern change that
// needs a server change can't land a night early, or the server change a night
// late. The group's slot is the latest of its members' (so every member's notice is
// honoured); if any member is held, red, unmergeable, or open without the label, no
// member merges. A referenced PR that is already merged or closed doesn't block.
//
// Merging here rather than in a workflow: a merge made with a workflow's own
// GITHUB_TOKEN starts no other workflows, and Lantern's release runs on push to
// main. The App's token does start them. merge-window.yml stays as the by-hand tool.
//
// Why the server owns the clock: GitHub's `schedule:` runs late by hours under load,
// and a merge at 05:40 instead of 02:00 breaks the one promise the banner makes.
//
// The promise is kept in both directions — nothing merges at a time the banner did
// not announce:
//   • a new commit on a PR reschedules it from scratch: it keeps the next 02:00 only
//     if a server deployment is still announced for it (SLOTS), or else the notice
//     restarts;
//   • a `hold` label (the admin's Hold button, or set by hand) pauses it, and
//     releasing the hold reschedules from scratch too. A held PR is no deployment
//     for others to join;
//   • a missed slot (this server was down at 02:00) is NOT caught up — it moves to
//     the next night, past the grace window;
//   • the merge re-reads every PR first and refuses a moved head commit.

const STATE_FILE = 'lich-update.json'
// Two GitHub calls a scan (one PR list per watched repo), so a minute is cheap, and
// it's most of how long a newly labelled PR takes to reach the banner.
const POLL_MS = 60_000
const MAX_SLEEP_MS = 60_000
const RETRY_DELAYS_MS = [30_000, 120_000]
/** How long after the slot a merge may still start — covers retries and a late
 *  timer, nothing more. Past it, the slot is missed and moves a night. */
const GRACE_MS = 15 * 60_000
/** After merging, how long to keep saying "restarting now" before giving up on the
 *  restart (a failed Railway build keeps the old deploy running). */
const MERGING_TIMEOUT_MS = 60 * 60_000

const ENABLED        = process.env['MAGILOOM_LICH_UPDATE_ENABLED'] === '1'
/** This server's own repo: the one whose merges restart it. */
const REPO           = process.env['MAGILOOM_LICH_UPDATE_REPO']  ?? 'jackfperryjr/magiserver'
const REF            = process.env['MAGILOOM_LICH_UPDATE_REF']   ?? 'main'
/** Every repo whose `scheduled-merge` PRs this server merges. Always includes REPO. */
const REPOS          = [...new Set([REPO, ...(process.env['MAGILOOM_SCHEDULED_MERGE_REPOS'] ?? 'jackfperryjr/l4nt3rn')
  .split(',').map(s => s.trim()).filter(Boolean)])]
/** Old repo name → current one, for `Merges with:` lines written before a rename.
 *  GitHub redirects an old name, so `magiloom#306` still reads as an open PR; keyed
 *  as-is it is a third, unlabelled "member" of the pair and blocks the whole group
 *  (it held magiserver#58 + l4nt3rn#306 for a night). Every key goes through it, so
 *  grouping, slots and the merge all see one PR. `old=new,old=new`. */
const REPO_ALIASES   = parseAliases(process.env['MAGILOOM_REPO_ALIASES'] ?? 'jackfperryjr/magiloom=jackfperryjr/l4nt3rn')
const CHECK_WORKFLOW = 'lich-update-check.yml'
const LICH_LABEL     = 'lich-update'
const MERGE_LABEL    = 'scheduled-merge'
const HOLD_LABEL     = 'hold'
const CHECK_AT       = process.env['MAGILOOM_LICH_CHECK_AT']     ?? '10:00'
const MERGE_AT       = process.env['MAGILOOM_LICH_MERGE_AT']     ?? '02:00'
const TZ             = process.env['MAGILOOM_LICH_UPDATE_TZ']    ?? 'America/Chicago'
const MIN_NOTICE_MS  = Number(process.env['MAGILOOM_LICH_MIN_NOTICE_HOURS'] ?? 6) * 3600_000

type Phase = 'scheduled' | 'held' | 'merging'
type Kind = 'lich-update' | 'feature'

export interface Pending {
  repo: string
  pr: number
  url: string
  title: string
  kind: Kind
  from: string | null
  to: string | null
  /** Head commit the schedule was announced for. A different one reschedules. */
  sha: string
  /** PRs this one must merge with, as "owner/repo#N". */
  pairs: string[]
  mergeAt: number
  phase: Phase
  /** When the merge went through (phase 'merging'). */
  mergingSince: number | null
}

interface Outcome { at: number; ok: boolean; error: string | null }

interface State {
  pending: Pending[]
  lastCheck: Outcome | null
  lastMerge: (Outcome & { pr: number | null; prs?: string[] }) | null
  lastPoll: Outcome | null
}

/** What clients see. Held schedules are only shown to admins (see notice()). */
export interface MaintenanceNotice {
  kind: 'lich-update' | 'server-update'
  phase: Phase
  /** Epoch ms of the merge; the restart follows within minutes. */
  at: number
  from: string | null
  to: string | null
  /** What is being installed, e.g. "Feature set 063." (server-update only). */
  title?: string
}

export interface LichUpdateStatus extends State {
  enabled: boolean
  armed: boolean
  auth: 'app' | 'pat' | null
  repo: string
  repos: string[]
  checkAt: string
  mergeAt: string
  tz: string
  nextCheck: number | null
}

const auths = new Map<string, GitHubAuth>()
let statePath = ''
let state: State = { pending: [], lastCheck: null, lastMerge: null, lastPoll: null }
let nextCheck: number | null = null
let nextPoll = 0
let timer: ReturnType<typeof setTimeout> | null = null
let started = false
let merging = false
let polling: Promise<void> | null = null

function log(msg: string): void {
  // eslint-disable-next-line no-console
  console.log(`[merge-schedule] ${msg}`)
}

/** `old=new,old=new` → lower-cased map. Exported for the test. */
export function parseAliases(spec: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const part of spec.split(',')) {
    const [from, to] = part.split('=').map(s => s.trim().toLowerCase())
    if (from && to && from !== to) out.set(from, to)
  }
  return out
}
/** A repo's current name: aliases resolved (chains too), case folded. */
export function canonicalRepo(repo: string, aliases: Map<string, string> = REPO_ALIASES): string {
  let r = repo.toLowerCase()
  for (let i = 0; i < 8 && aliases.has(r); i++) r = aliases.get(r)!
  return r
}
const keyOf = (repo: string, pr: number): string => `${canonicalRepo(repo)}#${pr}`
const pKey = (p: Pending): string => keyOf(p.repo, p.pr)
const authFor = (repo: string): GitHubAuth => auths.get(repo.toLowerCase()) ?? auths.get(REPO.toLowerCase())!

function loadState(): void {
  if (!existsSync(statePath)) return
  try {
    const raw = JSON.parse(readFileSync(statePath, 'utf8')) as Partial<State> & { pending?: unknown }
    // Before set 063 there was one pending Lich bump, stored as an object.
    const pending = Array.isArray(raw.pending) ? raw.pending as Pending[]
      : raw.pending ? [{ repo: REPO, kind: 'lich-update', pairs: [], ...(raw.pending as object) } as unknown as Pending] : []
    state = { ...state, ...raw, pending }
  } catch { /* a corrupt file only loses the schedule; the next poll rebuilds one */ }
}

function saveState(): void {
  try { writeFileSync(statePath, JSON.stringify(state, null, 2)) }
  catch (err) { log(`could not persist state: ${String(err)}`) }
  announceNotice()
}

/** Emits 'change' whenever the banner feed (maintenanceNotice, for players or for
 *  admins) differs from the last one announced. The gateway relays it to every open
 *  web client as `maintenance:changed`, and each re-reads GET /maintenance with its
 *  own credentials, so a new, held or merging slot shows without a page refresh. */
export const maintenanceChanges = new EventEmitter()
maintenanceChanges.setMaxListeners(0)   // one listener per connected client
let lastNotice = ''
function announceNotice(): void {
  const k = JSON.stringify([maintenanceNotice(false), maintenanceNotice(true)])
  if (k === lastNotice) return
  lastNotice = k
  maintenanceChanges.emit('change')
}

function time(s: string, fallback: string, name: string): { hh: number; mm: number } {
  const t = parseHHMM(s)
  if (t) return t
  log(`${name}="${s}" is not HH:MM — using ${fallback}`)
  return parseHHMM(fallback)!
}
const checkTime = (): { hh: number; mm: number } => time(CHECK_AT, '10:00', 'MAGILOOM_LICH_CHECK_AT')
const mergeTime = (): { hh: number; mm: number } => time(MERGE_AT, '02:00', 'MAGILOOM_LICH_MERGE_AT')

/** The merge slot for a schedule fixed at `from`: the first MERGE_AT at least
 *  MIN_NOTICE_MS away. Exported for the test. */
export function slotFor(from: number, tz = TZ, at = mergeTime(), noticeMs = MIN_NOTICE_MS): number {
  return nextAfter(from + noticeMs, tz, at.hh, at.mm)
}

/** "Bump Lich v5.24.0 → v5.25.0" (lich-update-check.yml's title) → the two tags. */
export function parseBumpTitle(title: string): { from: string | null; to: string | null } {
  const m = /(v?\d+(?:\.\d+)+\S*)\s*(?:→|->)\s*(v?\d+(?:\.\d+)+\S*)/.exec(title)
  return m ? { from: m[1]!, to: m[2]! } : { from: null, to: null }
}

/** `Merges with: jackfperryjr/magiserver#43, #12` → ["jackfperryjr/magiserver#43",
 *  "<repo>#12"]. A bare #N is in the PR's own repo. Exported for the test. */
export function parsePairs(body: string | null | undefined, repo: string): string[] {
  const out = new Set<string>()
  for (const line of (body ?? '').matchAll(/^\s*\**\s*merges with\s*\**\s*:\s*(.+)$/gim)) {
    for (const m of line[1]!.matchAll(/(?:([\w.-]+\/[\w.-]+))?#(\d+)/g)) out.add(keyOf(m[1] ?? repo, Number(m[2])))
  }
  return [...out]
}

export interface GhPull {
  number: number
  title: string
  html_url: string
  draft?: boolean
  body?: string | null
  head: { sha: string; ref?: string }
  labels: { name: string }[]
  /** Added by us; absent in the test fixtures, meaning this server's repo. */
  repo?: string
}

async function openScheduled(): Promise<GhPull[]> {
  const out: GhPull[] = []
  const errors: string[] = []
  for (const repo of REPOS) {
    try {
      const pulls = await githubRequest(authFor(repo), 'GET', `/repos/${repo}/pulls?state=open&per_page=50`) as GhPull[]
      for (const p of pulls) {
        const names = p.labels.map(l => l.name)
        if (names.includes(MERGE_LABEL) || (repo === REPO && names.includes(LICH_LABEL))) out.push({ ...p, repo })
      }
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err))
    }
  }
  // A repo we can't read must not look like "no PRs there": that would clear its
  // schedule. Fail the whole poll and keep what we had.
  if (errors.length) throw new Error(errors.join(' · '))
  return out.sort((a, b) => a.number - b.number)
}

/**
 * Pure reconcile step for ONE PR: given what is on GitHub now and what we last
 * announced, decide what to announce next. Exported for the test — every rule about
 * when a single schedule moves lives here.
 */
export function reconcile(prev: Pending | null, pr: GhPull | null, now: number, slot: (from: number, repo: string) => number): Pending | null {
  if (!pr) {
    // The PR merged (or closed) under us. While a merge we did is in flight the
    // restart is still coming, so keep saying so until it lands or times out.
    if (prev?.phase === 'merging' && prev.mergingSince != null && now - prev.mergingSince < MERGING_TIMEOUT_MS) return prev
    return null
  }
  const repo = pr.repo ?? REPO
  const held = !!pr.draft || pr.labels.some(l => l.name === HOLD_LABEL)
  const kind: Kind = pr.labels.some(l => l.name === LICH_LABEL) ? 'lich-update' : 'feature'
  const base = {
    repo, pr: pr.number, url: pr.html_url, title: pr.title, kind, sha: pr.head.sha,
    pairs: parsePairs(pr.body, repo), ...(kind === 'lich-update' ? parseBumpTitle(pr.title) : { from: null, to: null }),
  }

  const fresh = !prev || prev.pr !== pr.number || prev.sha !== pr.head.sha
  if (fresh) return { ...base, mergeAt: slot(now, repo), phase: held ? 'held' : 'scheduled', mergingSince: null }
  if (held) return { ...prev, ...base, phase: 'held', mergingSince: null }
  // Hold released: a fresh notice period, never "merging in 4 minutes" out of nowhere.
  if (prev.phase === 'held') return { ...prev, ...base, mergeAt: slot(now, repo), phase: 'scheduled' }
  if (prev.phase === 'merging') {
    // Still open long after the merge — it was refused or failed. Try again on the
    // next slot, with the usual notice.
    if (prev.mergingSince != null && now - prev.mergingSince > MERGING_TIMEOUT_MS) {
      return { ...prev, ...base, mergeAt: slot(now, repo), phase: 'scheduled', mergingSince: null }
    }
    return { ...prev, ...base }
  }
  // Missed the slot entirely (server down across it): next night, not now.
  if (now > prev.mergeAt + GRACE_MS) return { ...prev, ...base, mergeAt: slot(now, repo) }
  return { ...prev, ...base }
}

/** Groups of PRs that merge together: every PR linked to another by `Merges with`,
 *  in either direction. Members are keys; a key not in `pending` is a reference to
 *  a PR we aren't scheduling (unlabelled, merged, or closed). Exported for the test. */
export function groups(pending: Pending[]): string[][] {
  const parent = new Map<string, string>()
  const find = (k: string): string => {
    if (!parent.has(k)) parent.set(k, k)
    let r = k
    while (parent.get(r) !== r) r = parent.get(r)!
    parent.set(k, r)
    return r
  }
  const union = (a: string, b: string): void => { parent.set(find(a), find(b)) }
  for (const p of pending) { find(pKey(p)); for (const q of p.pairs) union(pKey(p), q) }
  const out = new Map<string, string[]>()
  for (const k of parent.keys()) {
    const r = find(k)
    out.set(r, [...(out.get(r) ?? []), k])
  }
  return [...out.values()].map(g => g.sort())
}

/** Pure: the full schedule from the previous one and what's open now. Each PR is
 *  reconciled on its own, then every group's scheduled members are moved to the
 *  group's latest slot, so the pair is announced — and merged — as one.
 *  `slot` is the noticed slot (a new server deployment); `soonest` is the next
 *  merge time with no notice, which other repos take, and which a server PR takes
 *  when a server deployment is already scheduled for it (see SLOTS above). */
export function reconcileAll(prev: Pending[], prs: GhPull[], now: number, slot: (from: number) => number,
                             soonest: (from: number) => number = from => slotFor(from, TZ, mergeTime(), 0)): Pending[] {
  const deploys = new Set(prev.filter(p => p.repo === REPO && p.phase === 'scheduled' && p.mergeAt > now).map(p => p.mergeAt))
  const pick = (from: number, repo: string): number => {
    const next = soonest(from)
    return repo !== REPO || deploys.has(next) ? next : slot(from)
  }
  const prevBy = new Map(prev.map(p => [pKey(p), p]))
  const next: Pending[] = []
  const seen = new Set<string>()
  for (const pr of prs) {
    const k = keyOf(pr.repo ?? REPO, pr.number)
    seen.add(k)
    const p = reconcile(prevBy.get(k) ?? null, pr, now, pick)
    if (p) next.push(p)
  }
  for (const p of prev) {
    if (seen.has(pKey(p))) continue
    const kept = reconcile(p, null, now, pick)
    if (kept) next.push(kept)
  }
  const by = new Map(next.map(p => [pKey(p), p]))
  for (const g of groups(next)) {
    const members = g.map(k => by.get(k)).filter((p): p is Pending => !!p && p.phase === 'scheduled')
    if (members.length < 2) continue
    const at = Math.max(...members.map(p => p.mergeAt))
    for (const p of members) p.mergeAt = at
  }
  return next
}

async function poll(): Promise<void> {
  if (!auths.size) return
  if (polling) return polling
  polling = (async () => {
    try {
      const prs = await openScheduled()
      const before = new Map(state.pending.map(p => [pKey(p), p]))
      state.pending = reconcileAll(state.pending, prs, Date.now(), from => slotFor(from))
      state.lastPoll = { at: Date.now(), ok: true, error: null }
      for (const p of state.pending) {
        const b = before.get(pKey(p))
        if (b && b.mergeAt === p.mergeAt && b.phase === p.phase) continue
        log(`${pKey(p)} ${p.title}: ${p.phase}${p.phase === 'scheduled' ? ` for ${new Date(p.mergeAt).toISOString()}` : ''}`)
        if (p.phase === 'scheduled' && !b) {
          const restart = p.repo === REPO ? ', which restarts the server' : ''
          notify(`🏮 **Scheduled merge:** ${p.repo}#${p.pr} ${p.title}. Merging ${when(p.mergeAt, TZ)}${restart}. ${adminLink('Hold it in /admin')}`)
        }
      }
      for (const k of before.keys()) if (!state.pending.some(p => pKey(p) === k)) log(`${k} no longer pending`)
    } catch (err) {
      state.lastPoll = { at: Date.now(), ok: false, error: err instanceof Error ? err.message : String(err) }
      log(`poll failed: ${state.lastPoll.error}`)
    } finally {
      saveState()
      nextPoll = Date.now() + POLL_MS
      polling = null
    }
  })()
  return polling
}

async function withRetry(what: string, fn: () => Promise<void>): Promise<string | null> {
  for (let attempt = 0; ; attempt++) {
    try { await fn(); return null } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const delay = RETRY_DELAYS_MS[attempt]
      if (delay == null) { log(`${what} failed permanently: ${message}`); return message }
      log(`${what} failed (${message}) — retrying in ${Math.round(delay / 1000)}s`)
      await new Promise(r => setTimeout(r, delay).unref())
    }
  }
}

async function runCheck(reason: string): Promise<Outcome> {
  const error = await withRetry('check dispatch', () => dispatchWorkflow(authFor(REPO), REPO, CHECK_WORKFLOW, REF))
  state.lastCheck = { at: Date.now(), ok: !error, error }
  saveState()
  if (error) notify(`⚠️ **Lich release check failed** to dispatch: ${error}. ${adminLink('Check now from /admin')}`)
  if (!error) {
    log(`dispatched ${CHECK_WORKFLOW} (${reason})`)
    // The workflow builds and smoke-tests an image before it opens anything, which
    // takes a while; look again sooner than the regular cadence so the banner shows.
    nextPoll = Math.min(nextPoll, Date.now() + 2 * 60_000)
  }
  return state.lastCheck
}

// ── The merge ───────────────────────────────────────────────────────────────────

interface GhPullFull {
  state: string
  merged: boolean
  draft?: boolean
  mergeable: boolean | null
  mergeable_state: string
  title: string
  head: { sha: string; ref: string; repo: { full_name: string } | null }
  labels: { name: string }[]
}

function splitKey(k: string): { repo: string; pr: number } {
  const i = k.lastIndexOf('#')
  return { repo: k.slice(0, i), pr: Number(k.slice(i + 1)) }
}

async function readPull(repo: string, pr: number): Promise<GhPullFull> {
  // GitHub computes mergeability lazily: the first read after a push can say null.
  for (let i = 0; ; i++) {
    const p = await githubRequest(authFor(repo), 'GET', `/repos/${repo}/pulls/${pr}`) as GhPullFull
    if (p.mergeable !== null || i >= 4) return p
    await new Promise(r => setTimeout(r, 3000))
  }
}

/** Checks that are best effort by design and never hold a merge. Lantern's macOS
 *  packaging leg is optional in its workflow (hosted mac runners are often
 *  unavailable, and the job is cancelled without running), but GitHub still reports
 *  the cancelled run, and counting it put a paired merge off a night. A queued one
 *  isn't waited for either. */
const OPTIONAL_CHECK = /^build \(macos/i

/** Names of the finished checks that keep a PR from merging: anything not green,
 *  except the optional ones above. */
export function blockingChecks(runs: { name: string; conclusion: string | null }[]): string[] {
  return runs
    .filter(r => !OPTIONAL_CHECK.test(r.name))
    .filter(r => !['success', 'neutral', 'skipped'].includes(r.conclusion ?? ''))
    .map(r => r.name)
}

/** Why `p` must not merge right now, or null when it may. Same guards as
 *  merge-window.yml: open, not draft, still labelled, not held, the announced head,
 *  mergeable, and every check finished green. */
async function refusal(p: Pending): Promise<string | null> {
  const pull = await readPull(p.repo, p.pr)
  if (pull.state !== 'open') return 'not open'
  if (pull.draft) return 'draft'
  const labels = pull.labels.map(l => l.name)
  if (!labels.includes(MERGE_LABEL) && !labels.includes(LICH_LABEL)) return 'label removed'
  if (labels.includes(HOLD_LABEL)) return 'on hold'
  if (pull.head.sha !== p.sha) return `head moved (${pull.head.sha.slice(0, 7)}, announced ${p.sha.slice(0, 7)})`
  if (pull.mergeable !== true) return `not mergeable (${pull.mergeable_state})`
  const runs = await githubRequest(authFor(p.repo), 'GET', `/repos/${p.repo}/commits/${p.sha}/check-runs?per_page=100`) as
    { check_runs: { name: string; status: string; conclusion: string | null }[] }
  const running = runs.check_runs.filter(r => r.status !== 'completed' && !OPTIONAL_CHECK.test(r.name))
  if (running.length) return `${running.length} check(s) still running`
  const bad = blockingChecks(runs.check_runs)
  if (bad.length) return `check not green: ${bad.join(', ')}`
  const status = await githubRequest(authFor(p.repo), 'GET', `/repos/${p.repo}/commits/${p.sha}/status`) as
    { state: string; total_count: number }
  if (status.total_count > 0 && status.state !== 'success') return `commit status ${status.state}`
  return null
}

/** A paired PR we aren't scheduling: fine if it's already merged or closed, a
 *  blocker if it's still open (it would land on its own, later, or never). */
async function externalRefusal(k: string): Promise<string | null> {
  const { repo, pr } = splitKey(k)
  try {
    const p = await githubRequest(authFor(repo), 'GET', `/repos/${repo}/pulls/${pr}`) as
      { state: string; base?: { repo?: { full_name?: string } } }
    if (p.state !== 'open') return null
    // GitHub followed a rename we have no alias for: say so, rather than blaming a label.
    const actual = p.base?.repo?.full_name
    if (actual && actual.toLowerCase() !== repo.toLowerCase()) {
      return `paired ${repo}#${pr} is ${actual}#${pr} (repo renamed): fix the Merges with line or add ${repo}=${actual} to MAGILOOM_REPO_ALIASES`
    }
    return `paired ${repo}#${pr} is open without the ${MERGE_LABEL} label`
  } catch (err) {
    return `paired ${repo}#${pr} could not be read (${err instanceof Error ? err.message : String(err)})`
  }
}

async function mergeOne(p: Pending): Promise<void> {
  const pull = await readPull(p.repo, p.pr)
  await githubRequest(authFor(p.repo), 'PUT', `/repos/${p.repo}/pulls/${p.pr}/merge`, {
    merge_method: 'squash', sha: p.sha,
    // The squash subject is the PR title, not the branch's last commit subject.
    commit_title: `${p.title} (#${p.pr})`,
  })
  // Branch clean-up is a nicety: never let it fail the merge.
  if (pull.head.repo?.full_name?.toLowerCase() === p.repo.toLowerCase()) {
    await githubRequest(authFor(p.repo), 'DELETE', `/repos/${p.repo}/git/refs/heads/${encodeURIComponent(pull.head.ref)}`).catch(() => {})
  }
}

/** The groups whose slot has come, each as its pending members plus any references
 *  to PRs we aren't scheduling. A group with a member not 'scheduled' isn't due. */
function dueGroups(now: number): { members: Pending[]; external: string[] }[] {
  const by = new Map(state.pending.map(p => [pKey(p), p]))
  const out: { members: Pending[]; external: string[] }[] = []
  for (const g of groups(state.pending)) {
    const members = g.map(k => by.get(k)).filter((p): p is Pending => !!p)
    if (!members.length || members.some(p => p.phase !== 'scheduled')) continue
    const at = Math.max(...members.map(p => p.mergeAt))
    if (now < at || now > at + GRACE_MS) continue
    out.push({ members, external: g.filter(k => !by.has(k)) })
  }
  return out
}

async function runMerges(): Promise<void> {
  if (merging) return
  merging = true
  try {
    // Re-read GitHub right before acting: a hold or a new commit in the last five
    // minutes must win over the schedule we had cached.
    await poll()
    for (const g of dueGroups(Date.now())) await mergeGroup(g.members, g.external)
  } finally {
    merging = false
  }
}

async function mergeGroup(members: Pending[], external: string[]): Promise<void> {
  const names = members.map(p => `${p.repo}#${p.pr}`)
  const label = names.join(' + ')

  // Every member must be mergeable before any is merged: a half-merged pair is the
  // one outcome pairing exists to prevent.
  const problems: string[] = []
  for (const k of external) { const r = await externalRefusal(k); if (r) problems.push(r) }
  for (const p of members) {
    try { const r = await refusal(p); if (r) problems.push(`${p.repo}#${p.pr}: ${r}`) }
    catch (err) { problems.push(`${p.repo}#${p.pr}: ${err instanceof Error ? err.message : String(err)}`) }
  }
  if (problems.length) {
    const nextAt = slotFor(Date.now())
    for (const p of members) {
      const i = state.pending.findIndex(x => pKey(x) === pKey(p))
      if (i !== -1) state.pending[i] = { ...state.pending[i]!, mergeAt: nextAt }
    }
    state.lastMerge = { at: Date.now(), ok: false, error: problems.join(' · '), pr: members[0]!.pr, prs: names }
    saveState()
    log(`not merging ${label}: ${problems.join(' · ')}`)
    notify(`⚠️ **Not merging** ${label}: ${problems.join(' · ').slice(0, 500)}. Moved to ${when(nextAt, TZ)}. ${adminLink('See /admin')}`)
    return
  }

  // This repo last: its merge is the one that restarts us.
  const order = [...members].sort((a, b) => Number(a.repo === REPO) - Number(b.repo === REPO) || a.pr - b.pr)
  const merged: string[] = []
  let error: string | null = null
  for (const p of order) {
    error = await withRetry(`merge ${p.repo}#${p.pr}`, () => mergeOne(p))
    if (error) { error = `${p.repo}#${p.pr}: ${error}`; break }
    merged.push(`${p.repo}#${p.pr}`)
    const i = state.pending.findIndex(x => pKey(x) === pKey(p))
    if (i !== -1) state.pending[i] = { ...state.pending[i]!, phase: 'merging', mergingSince: Date.now() }
    saveState()
    log(`merged ${p.repo}#${p.pr} @ ${p.sha.slice(0, 7)}`)
  }
  state.lastMerge = { at: Date.now(), ok: !error, error, pr: members[0]!.pr, prs: names }
  saveState()
  if (!error) {
    const restarts = members.some(p => p.repo === REPO) ? ' The server restarts once it deploys.' : ''
    notify(`🏮 **Merged** ${label}: ${members.map(p => p.title).join(' / ')}.${restarts}`)
  } else if (merged.length) {
    notify(`🚨 **Paired merge half-done**: merged ${merged.join(', ')} but ${error}. Merge the rest by hand. ${adminLink('See /admin')}`)
  } else {
    const nextAt = slotFor(Date.now())
    for (const p of members) {
      const i = state.pending.findIndex(x => pKey(x) === pKey(p))
      if (i !== -1) state.pending[i] = { ...state.pending[i]!, mergeAt: nextAt }
    }
    saveState()
    notify(`⚠️ **Merge failed** for ${label}: ${error}. Moved to ${when(nextAt, TZ)}. ${adminLink('See /admin')}`)
  }
}

function tick(): void {
  const now = Date.now()
  if (nextCheck != null && now >= nextCheck) {
    const { hh, mm } = checkTime()
    nextCheck = nextAfter(now, TZ, hh, mm)
    void runCheck('scheduled')
  }
  if (dueGroups(now).length) void runMerges()
  else if (now >= nextPoll) void poll()
  timer = setTimeout(tick, MAX_SLEEP_MS)
  timer.unref()
}

/** Start the schedule. A no-op unless MAGILOOM_LICH_UPDATE_ENABLED=1 and a GitHub
 *  credential is configured. */
export function startLichUpdateCron(dataDir: string): void {
  if (started || !ENABLED) return
  for (const repo of REPOS) {
    const a = resolveGitHubAuth(repo)
    if (a) auths.set(repo.toLowerCase(), a)
  }
  if (!auths.size) {
    log('enabled but no GitHub credential — set MAGILOOM_GITHUB_APP_ID + MAGILOOM_GITHUB_APP_KEY')
    return
  }
  started = true
  if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true })
  statePath = join(dataDir, STATE_FILE)
  loadState()
  // Booting with a merge in flight means this IS the restart it was waiting for (or
  // the old process died). Either way each PR's own state now decides; poll() below
  // drops merged ones and reschedules any somehow still open.
  for (const [i, p] of state.pending.entries()) {
    if (p.phase === 'merging') { log(`booted after merging ${pKey(p)}`); state.pending[i] = { ...p, mergingSince: 0 } }
  }
  const { hh, mm } = checkTime()
  nextCheck = nextAfter(Date.now(), TZ, hh, mm)
  log(`armed — Lich checks at ${CHECK_AT}, merges at ${MERGE_AT} ${TZ}, watching ${REPOS.join(', ')}; next check ${new Date(nextCheck).toISOString()}`)
  void poll()
  tick()
}

export function stopLichUpdateCron(): void {
  if (timer) clearTimeout(timer)
  timer = null
  started = false
}

/** The group the banner is about: the soonest one that touches this server's repo
 *  (only those restart it). Merging beats scheduled beats held. */
function noticedGroup(admin: boolean): Pending[] | null {
  const by = new Map(state.pending.map(p => [pKey(p), p]))
  const rank = (ps: Pending[]): number =>
    ps.some(p => p.phase === 'merging') ? 0 : ps.some(p => p.phase === 'held') ? 2 : 1
  const candidates = groups(state.pending)
    .map(g => g.map(k => by.get(k)).filter((p): p is Pending => !!p))
    .filter(ps => ps.some(p => p.repo === REPO))
    .filter(ps => admin || rank(ps) !== 2)
    .sort((a, b) => rank(a) - rank(b) || Math.max(...a.map(p => p.mergeAt)) - Math.max(...b.map(p => p.mergeAt)))
  return candidates[0] ?? null
}

/** The banner feed. Players see a scheduled or in-progress restart; a held one is
 *  not a restart anyone needs warning about, so only admins (who can release it) see it. */
export function maintenanceNotice(admin: boolean): MaintenanceNotice | null {
  const g = noticedGroup(admin)
  if (!g) return null
  const phase: Phase = g.some(p => p.phase === 'merging') ? 'merging' : g.some(p => p.phase === 'held') ? 'held' : 'scheduled'
  const lich = g.find(p => p.kind === 'lich-update')
  const server = g.find(p => p.repo === REPO)!
  return lich
    ? { kind: 'lich-update', phase, at: Math.max(...g.map(p => p.mergeAt)), from: lich.from, to: lich.to }
    : { kind: 'server-update', phase, at: Math.max(...g.map(p => p.mergeAt)), from: null, to: null, title: server.title }
}

/** Admin Hold / Resume: toggles the `hold` label on every PR in a group — the one the
 *  banner shows, or the one containing `target` ("owner/repo#N") — then re-reads
 *  GitHub so the answer reflects it, not our intent. */
export async function setLichUpdateHold(hold: boolean, target?: string): Promise<{ ok: boolean; error?: string; notice?: MaintenanceNotice | null }> {
  if (!auths.size) return { ok: false, error: 'Scheduled merges are not configured on this server.' }
  await poll()
  const by = new Map(state.pending.map(p => [pKey(p), p]))
  const g = target
    ? (groups(state.pending).find(ks => ks.includes(target.toLowerCase())) ?? []).map(k => by.get(k)).filter((p): p is Pending => !!p)
    : noticedGroup(true) ?? []
  if (!g.length) return { ok: false, error: 'Nothing is scheduled to merge.' }
  if (g.some(p => p.phase === 'merging')) return { ok: false, error: 'It is already merging.' }
  try {
    for (const p of g) {
      if (hold) {
        await githubRequest(authFor(p.repo), 'POST', `/repos/${p.repo}/issues/${p.pr}/labels`, { labels: [HOLD_LABEL] })
      } else {
        await githubRequest(authFor(p.repo), 'DELETE', `/repos/${p.repo}/issues/${p.pr}/labels/${HOLD_LABEL}`)
          .catch((err: Error) => { if (!/-> 404/.test(err.message)) throw err })   // already gone
      }
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
  log(`${g.map(pKey).join(' + ')} ${hold ? 'held' : 'released'} by an admin`)
  await poll()
  return { ok: true, notice: maintenanceNotice(true) }
}

/** /admin "Check now" — runs the release check outside its 10:00 slot. */
export async function triggerLichCheckNow(): Promise<{ ok: boolean; error?: string }> {
  if (!auths.size) return { ok: false, error: 'Lich update scheduling is not configured on this server.' }
  const r = await runCheck('manual')
  return r.ok ? { ok: true } : { ok: false, error: r.error ?? 'dispatch failed' }
}

export function lichUpdateStatus(): LichUpdateStatus {
  return {
    ...state,
    enabled: ENABLED,
    armed: started,
    auth: auths.get(REPO.toLowerCase())?.kind ?? null,
    repo: REPO, repos: REPOS, checkAt: CHECK_AT, mergeAt: MERGE_AT, tz: TZ,
    nextCheck,
  }
}
