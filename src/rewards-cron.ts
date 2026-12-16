import { join } from 'path'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'fs'
import { notify, adminLink } from './discord-notify'
import { dayKey, targetOn, parseHHMM } from './lib/zoned-clock'
import { sgeAuth, type SGECharacter, type SGELaunchKey } from './lib/sge-auth'
import { claimStoreReward } from './lib/store-rewards'
import { loginCharacter, type LoginOutcome } from './lib/reward-login'
import { decryptString } from './crypto'
import type { UserRegistry } from './user-context'
import type { AccountStore } from './accounts'

// ── Daily rewards ───────────────────────────────────────────────────────────────
// Each Magiloom user can turn this on in Lantern (Settings → Daily rewards). At the
// time they pick, for each DragonRealms account they ticked:
//   1. claim the store's subscription reward (lib/store-rewards.ts);
//   2. log every character in to collect its daily login reward (lib/reward-login.ts);
//   3. in that same login, take stock: LOOK IN MY PORTAL (an eddy's contents only
//      show in INVENTORY LIST after it), INVENTORY LIST, VAULT STANDARD — filed in the
//      user's account inventory exactly as if they'd been typed — then QUIT.
//
// This replaces the lootify repo's GitHub Action (elanthia-online/simu-rewards),
// which this server used to dispatch at 03:00. Doing it here means:
//   • the inventory lands straight in holdings, with no upload path to secure;
//   • a character already connected through this server is SKIPPED, not logged in
//     on top of — a second login takes the character over and would boot a player
//     (or an overnight Lich run) off it;
//   • no GitHub queue or credential stands between the clock and the claim.
//
// Credentials: the DR passwords Lantern saves on each successful sign-in, encrypted
// at rest under MAGILOOM_SECRET (crypto.ts). Only accounts with a saved password can
// be ticked. Nothing new is stored.
//
// Times are Central (TZ), like every other scheduled job here. Server updates merge
// at 02:00 Central (lich-update-cron.ts), so the default 03:00 is clear of them.
//
// Runs go through ONE queue, one user at a time: they are a burst of logins against
// Simu, and nothing gains from overlapping them. A day counts as done only when a
// user's run FINISHES, so a restart mid-run is caught up on boot (within
// CATCHUP_HOURS). Re-running is harmless: a claimed reward is a no-op the second
// time, and the inventory simply refreshes.

const CONFIG_FILE = 'rewards.json'
const STATUS_FILE = 'rewards-status.json'
const TICK_MS = 60_000
const CHARACTER_ATTEMPTS = 3
const CHARACTER_TIMEOUT_MS = 120_000

/** Master switch: off means no tab in Lantern and nothing ever runs. */
const ENABLED    = process.env['MAGILOOM_REWARDS_ENABLED'] === '1'
const TZ         = process.env['MAGILOOM_REWARDS_TZ'] ?? 'America/Chicago'
/** How late a missed run is still worth making. Past this the day is skipped:
 *  claiming at 23:00 for a 03:00 job puts the claim on the wrong side of the day. */
const CATCHUP_MS = Number(process.env['MAGILOOM_REWARDS_CATCHUP_HOURS'] ?? 6) * 3600_000
/** eAccess game codes offered in Lantern. */
export const REWARD_GAMES = ['DR', 'DRX', 'DRF'] as const

// ── Shapes (also what Lantern and /admin render) ────────────────────────────────

export interface RewardsConfig {
  enabled:   boolean
  /** "HH:MM" in TZ. */
  at:        string
  game:      string
  /** DR accounts to include, lower-case. */
  accounts:  string[]
  inventory: boolean
  /** When the schedule last changed: a time moved to earlier than now doesn't fire
   *  today as if it were a missed run. */
  changedAt: number
}

export interface CharacterResult {
  name:    string
  status:  'ok' | 'skipped' | 'error'
  reward?: string
  /** Item counts filed in the account inventory, when the stock-take ran. */
  inv?:    number
  vault?:  number
  notes?:  string[]
  error?:  string
}

export interface AccountResult {
  account:    string
  store:      { ok: boolean; message: string; balance?: string }
  characters: CharacterResult[]
  error?:     string
}

export interface RunState {
  /** Local date of the last run that FINISHED — the catch-up dedupe key. */
  lastRunDay:     string | null
  lastStartedAt:  number | null
  lastFinishedAt: number | null
  lastResult:     'ok' | 'partial' | 'error' | null
  lastError:      string | null
  accounts:       AccountResult[]
}

/** rewards:get — everything the Settings tab shows. */
export interface RewardsView {
  available: boolean
  tz:        string
  games:     readonly string[]
  config:    RewardsConfig
  /** DR accounts with a saved password: the ones that can be ticked. */
  saved:     string[]
  status:    RunState & { running: boolean; queued: boolean; progress: string | null; nextRun: number | null }
}

export interface RewardsStatus {
  enabled: boolean
  armed:   boolean
  tz:      string
  running: string | null
  users:   { user: string; at: string; game: string; accounts: number; inventory: boolean; nextRun: number | null; state: RunState }[]
}

export interface RewardsDeps {
  dataDir:  string
  users:    UserRegistry
  accounts: AccountStore
  /** Whether a character is connected to the game through this server right now. */
  isOnline: (character: string) => boolean
}

const DEFAULT_CONFIG: RewardsConfig = { enabled: false, at: '03:00', game: 'DR', accounts: [], inventory: true, changedAt: 0 }
const EMPTY_STATE: RunState = { lastRunDay: null, lastStartedAt: null, lastFinishedAt: null, lastResult: null, lastError: null, accounts: [] }

// ── Module state ────────────────────────────────────────────────────────────────

let deps: RewardsDeps | null = null
let timer: ReturnType<typeof setTimeout> | null = null
let started = false
/** Users with rewards turned on (user id → nothing; their files are the truth). */
const enabledUsers = new Set<string>()
const queue: { userId: string; reason: string }[] = []
let current: { userId: string; progress: string | null } | null = null

function log(msg: string): void {
  // eslint-disable-next-line no-console
  console.log(`[rewards] ${msg}`)
}

const errMsg = (err: unknown): string => err instanceof Error ? err.message : String(err)

function readJson<T>(path: string, fallback: T): T {
  try { return existsSync(path) ? { ...fallback, ...JSON.parse(readFileSync(path, 'utf8')) as Partial<T> } : fallback }
  catch { return fallback }
}
function writeJson(path: string, value: unknown): void {
  try { writeFileSync(path, JSON.stringify(value, null, 2)) }
  catch (err) { log(`could not write ${path}: ${errMsg(err)}`) }
}

const dirOf     = (userId: string): string => deps!.users.get(userId).dir
const configOf  = (userId: string): RewardsConfig => readJson(join(dirOf(userId), CONFIG_FILE), DEFAULT_CONFIG)
const stateOf   = (userId: string): RunState => readJson(join(dirOf(userId), STATUS_FILE), EMPTY_STATE)
const saveState = (userId: string, s: RunState): void => writeJson(join(dirOf(userId), STATUS_FILE), s)

function savedAccounts(userId: string): string[] {
  return Object.keys(deps!.users.get(userId).settings.get('passwords') ?? {}).sort((a, b) => a.localeCompare(b))
}

/** "acct-<id>" → its email, for /admin and Discord; anything else as is. */
function who(userId: string): string {
  const m = /^acct-(.+)$/.exec(userId)
  return (m && deps?.accounts.getAccount(m[1]!)?.email) || userId
}

// ── Schedule ────────────────────────────────────────────────────────────────────

/** Today's target for `cfg`, or null when it doesn't run. */
function todaysTarget(cfg: RewardsConfig, now: number): number | null {
  const t = parseHHMM(cfg.at)
  return cfg.enabled && t ? targetOn(now, TZ, t.hh, t.mm) : null
}

/** Is a run due now? Exported for the test: the rules for "missed" live here. */
export function isDue(cfg: RewardsConfig, s: RunState, now: number, tz = TZ, catchupMs = CATCHUP_MS): boolean {
  const t = parseHHMM(cfg.at)
  if (!cfg.enabled || !t) return false
  const target = targetOn(now, tz, t.hh, t.mm)
  return now >= target
    && now - target <= catchupMs
    && target >= cfg.changedAt            // a time moved behind "now" waits for tomorrow
    && s.lastRunDay !== dayKey(now, tz)
}

function nextRunOf(cfg: RewardsConfig, s: RunState, now: number): number | null {
  const today = todaysTarget(cfg, now)
  if (today == null) return null
  if (now < today && today >= cfg.changedAt) return today
  if (isDue(cfg, s, now)) return now
  return todaysTarget(cfg, now + 24 * 3600_000)   // DST-safe enough: targetOn re-resolves the day
}

function enqueue(userId: string, reason: string): boolean {
  if (current?.userId === userId || queue.some(q => q.userId === userId)) return false
  queue.push({ userId, reason })
  void drain()
  return true
}

let draining = false
async function drain(): Promise<void> {
  if (draining) return
  draining = true
  try {
    for (let next = queue.shift(); next; next = queue.shift()) {
      current = { userId: next.userId, progress: null }
      try { await runUser(next.userId, next.reason) }
      catch (err) {
        const s = { ...stateOf(next.userId), lastFinishedAt: Date.now(), lastResult: 'error' as const, lastError: errMsg(err) }
        saveState(next.userId, s)
        log(`${next.userId}: run crashed — ${errMsg(err)}`)
        notify(`⚠️ **Daily rewards crashed** for ${who(next.userId)}: ${errMsg(err).slice(0, 300)} ${adminLink('Open /admin')}`)
      } finally {
        current = null
      }
    }
  } finally {
    draining = false
  }
}

function tick(): void {
  const now = Date.now()
  for (const userId of enabledUsers) {
    if (isDue(configOf(userId), stateOf(userId), now)) enqueue(userId, 'scheduled')
  }
  timer = setTimeout(tick, TICK_MS)
  timer.unref()
}

// ── eAccess ─────────────────────────────────────────────────────────────────────

async function characterList(account: string, password: string, game: string): Promise<SGECharacter[]> {
  const auth = await sgeAuth(account, password)
  if (!auth.ok) throw new Error(auth.error)
  const inst = await auth.selectInstance(game)
  if (!inst.ok) throw new Error(inst.error)
  inst.close()
  return inst.characters
}

async function launchKey(account: string, password: string, game: string, character: string): Promise<SGELaunchKey> {
  const auth = await sgeAuth(account, password)
  if (!auth.ok) throw new Error(auth.error)
  const inst = await auth.selectInstance(game)
  if (!inst.ok) throw new Error(inst.error)
  const c = inst.characters.find(x => x.name.toLowerCase() === character.toLowerCase())
  if (!c) { inst.close(); throw new Error(`${character} is no longer on ${account}`) }
  return inst.selectCharacter(c.id)
}

// ── One run ─────────────────────────────────────────────────────────────────────

async function runCharacter(userId: string, cfg: RewardsConfig, account: string, password: string, name: string): Promise<CharacterResult> {
  if (deps!.isOnline(name)) return { name, status: 'skipped', reward: 'connected right now — left alone' }

  let lastError = ''
  for (let attempt = 1; attempt <= CHARACTER_ATTEMPTS; attempt++) {
    const ac = new AbortController()
    const t = setTimeout(() => ac.abort(new Error(`gave up after ${CHARACTER_TIMEOUT_MS / 1000}s`)), CHARACTER_TIMEOUT_MS)
    try {
      const launch = await launchKey(account, password, cfg.game, name)
      const out: LoginOutcome = await loginCharacter(launch, { inventory: cfg.inventory, signal: ac.signal })
      const result: CharacterResult = { name, status: 'ok', reward: out.reward }
      const holdings = deps!.users.get(userId).holdings
      if (out.inv)   { holdings.put({ account, character: name, kind: 'inv',   items: out.inv });   result.inv = out.inv.length }
      if (out.vault) { holdings.put({ account, character: name, kind: 'vault', items: out.vault }); result.vault = out.vault.length }
      if (out.notes.length) result.notes = out.notes
      log(`${account}/${name}: ${out.reward}${result.inv != null ? ` · inv ${result.inv}` : ''}${result.vault != null ? ` · vault ${result.vault}` : ''}`)
      return result
    } catch (err) {
      lastError = errMsg(err)
      log(`${account}/${name}: attempt ${attempt}/${CHARACTER_ATTEMPTS} failed — ${lastError}`)
      if (attempt < CHARACTER_ATTEMPTS) await new Promise(r => setTimeout(r, 2000 * attempt))
    } finally {
      clearTimeout(t)
    }
  }
  return { name, status: 'error', error: lastError }
}

async function runAccount(userId: string, cfg: RewardsConfig, account: string, password: string,
                          onCharacter: (done: number, total: number, name: string) => void): Promise<AccountResult> {
  const result: AccountResult = { account, store: { ok: false, message: '' }, characters: [] }
  try {
    const s = await claimStoreReward(account, password, cfg.game)
    result.store = { ok: true, message: s.message, balance: s.balance }
    log(`${account}: store — ${s.message}${s.balance ? ` (balance ${s.balance})` : ''}`)
  } catch (err) {
    result.store = { ok: false, message: errMsg(err) }
    log(`${account}: store failed — ${errMsg(err)}`)
  }

  let characters: SGECharacter[]
  try { characters = await characterList(account, password, cfg.game) }
  catch (err) { result.error = `character list: ${errMsg(err)}`; return result }

  for (const [i, c] of characters.entries()) {
    onCharacter(i, characters.length, c.name)
    result.characters.push(await runCharacter(userId, cfg, account, password, c.name))
    await new Promise(r => setTimeout(r, 500))
  }
  return result
}

async function runUser(userId: string, reason: string): Promise<void> {
  const cfg = configOf(userId)
  let state: RunState = { ...stateOf(userId), lastStartedAt: Date.now(), lastError: null }
  saveState(userId, state)
  log(`${userId}: run started (${reason})`)

  const passwords = deps!.users.get(userId).settings.get('passwords') ?? {}
  const chosen = Object.keys(passwords)
    .filter(a => cfg.accounts.includes(a.toLowerCase()))
    .sort((a, b) => a.localeCompare(b))
  if (!chosen.length) {
    state = { ...state, lastRunDay: dayKey(Date.now(), TZ), lastFinishedAt: Date.now(), lastResult: 'error',
      lastError: 'No accounts to run: tick at least one in Settings → Daily rewards (only accounts with a saved password can be ticked).',
      accounts: [] }
    saveState(userId, state)
    return
  }

  const results: AccountResult[] = []
  for (const account of chosen) {
    const password = decryptString(passwords[account]!)
    if (password == null) {
      results.push({ account, store: { ok: false, message: 'skipped' }, characters: [],
        error: 'the saved password could not be read (the server key changed?) — sign in to this account in Lantern again' })
      continue
    }
    results.push(await runAccount(userId, cfg, account, password,
      (i, n, name) => { if (current) current.progress = `${account} · ${name} (${i + 1}/${n})` }))
    // Show finished accounts while the rest run.
    state = { ...state, accounts: [...results] }
    saveState(userId, state)
  }

  const failures: string[] = []
  for (const a of results) {
    if (a.error) failures.push(`${a.account}: ${a.error}`)
    if (!a.store.ok && a.store.message !== 'skipped') failures.push(`${a.account} store: ${a.store.message}`)
    for (const c of a.characters) if (c.status === 'error') failures.push(`${c.name}: ${c.error}`)
  }
  const anyOk = results.some(a => a.store.ok || a.characters.some(c => c.status === 'ok'))
  state = {
    lastRunDay: dayKey(Date.now(), TZ),
    lastStartedAt: state.lastStartedAt,
    lastFinishedAt: Date.now(),
    lastResult: failures.length === 0 ? 'ok' : anyOk ? 'partial' : 'error',
    lastError: failures.length ? failures.slice(0, 3).join(' · ') : null,
    accounts: results,
  }
  saveState(userId, state)
  log(`${userId}: run finished — ${state.lastResult}${failures.length ? `, ${failures.length} problem(s)` : ''}`)
  if (failures.length) {
    notify(`⚠️ **Daily rewards for ${who(userId)}: ${failures.length} problem(s)** — ${failures.slice(0, 3).join(' · ').slice(0, 600)} ${adminLink('Details on /admin')}`)
  }
}

// ── Lifecycle ───────────────────────────────────────────────────────────────────

/** A no-op unless MAGILOOM_REWARDS_ENABLED=1. */
export function startRewardsCron(d: RewardsDeps): void {
  if (started || !ENABLED) return
  started = true
  deps = d
  // Who has it on: one small file per user, read once here and kept current by
  // setRewards. Users who never opened the tab have no file.
  const root = join(d.dataDir, 'users')
  if (existsSync(root)) {
    for (const id of readdirSync(root)) {
      if (existsSync(join(root, id, CONFIG_FILE)) && configOf(id).enabled) enabledUsers.add(id)
    }
  }
  log(`armed — ${enabledUsers.size} user(s) with daily rewards on (${TZ})`)
  tick()   // also the boot catch-up: anyone whose run is due and unfinished runs now
}

export function stopRewardsCron(): void {
  if (timer) clearTimeout(timer)
  timer = null
  started = false
}

// ── Lantern (per user) ──────────────────────────────────────────────────────────

export function getRewards(userId: string): RewardsView {
  const view: RewardsView = {
    available: started, tz: TZ, games: REWARD_GAMES, config: DEFAULT_CONFIG, saved: [],
    status: { ...EMPTY_STATE, running: false, queued: false, progress: null, nextRun: null },
  }
  if (!started) return view
  const cfg = configOf(userId)
  const s = stateOf(userId)
  return {
    ...view, config: cfg, saved: savedAccounts(userId),
    status: {
      ...s,
      running:  current?.userId === userId,
      queued:   queue.some(q => q.userId === userId),
      progress: current?.userId === userId ? current.progress : null,
      nextRun:  nextRunOf(cfg, s, Date.now()),
    },
  }
}

/** rewards:set — validated, so a client can only describe its own schedule. */
export function setRewards(userId: string, patch: Partial<RewardsConfig>): RewardsView {
  if (!started) return getRewards(userId)
  const prev = configOf(userId)
  const next: RewardsConfig = { ...prev }
  if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled
  if (typeof patch.at === 'string') {
    const t = parseHHMM(patch.at)
    if (!t) throw new Error('Time must be HH:MM (24-hour).')
    next.at = `${String(t.hh).padStart(2, '0')}:${String(t.mm).padStart(2, '0')}`
  }
  if (typeof patch.game === 'string') {
    if (!(REWARD_GAMES as readonly string[]).includes(patch.game)) throw new Error('Unknown game.')
    next.game = patch.game
  }
  if (Array.isArray(patch.accounts)) {
    const saved = new Set(savedAccounts(userId).map(a => a.toLowerCase()))
    next.accounts = [...new Set(patch.accounts.filter((a): a is string => typeof a === 'string').map(a => a.toLowerCase()))]
      .filter(a => saved.has(a))
  }
  if (typeof patch.inventory === 'boolean') next.inventory = patch.inventory
  if (next.at !== prev.at || next.enabled !== prev.enabled) next.changedAt = Date.now()
  writeJson(join(dirOf(userId), CONFIG_FILE), next)
  if (next.enabled) enabledUsers.add(userId); else enabledUsers.delete(userId)
  return getRewards(userId)
}

/** rewards:run — this user's run, now (queued behind any other). */
export function runRewardsNow(userId: string): RewardsView {
  if (started) enqueue(userId, 'manual')
  return getRewards(userId)
}

// ── /admin ──────────────────────────────────────────────────────────────────────

/** Run every user who has rewards on, now. */
export function triggerRewardsNow(): { ok: boolean; error?: string; queued?: number } {
  if (!started) return { ok: false, error: 'Daily rewards are not enabled on this server (MAGILOOM_REWARDS_ENABLED=1).' }
  let n = 0
  for (const userId of enabledUsers) if (enqueue(userId, 'admin')) n++
  return { ok: true, queued: n }
}

export function rewardsStatus(): RewardsStatus {
  const now = Date.now()
  return {
    enabled: ENABLED, armed: started, tz: TZ,
    running: current ? `${who(current.userId)}${current.progress ? ` · ${current.progress}` : ''}` : null,
    users: started ? [...enabledUsers].sort().map(userId => {
      const cfg = configOf(userId), s = stateOf(userId)
      return { user: who(userId), at: cfg.at, game: cfg.game, accounts: cfg.accounts.length, inventory: cfg.inventory,
        nextRun: nextRunOf(cfg, s, now), state: s }
    }) : [],
  }
}
