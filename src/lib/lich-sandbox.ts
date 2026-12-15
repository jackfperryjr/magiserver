import {
  chmodSync, closeSync, constants, existsSync, lchownSync, lstatSync, mkdirSync, openSync,
  readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync,
  writeSync,
} from 'fs'
import { dirname, join, relative, isAbsolute, resolve, sep } from 'path'

// ── Lich sandbox ────────────────────────────────────────────────────────────────
// Lich runs whatever Ruby a player points it at (`;repository`, their own custom
// scripts). Before this, every Lich ran as root with the server's whole environment,
// so one bad script could read MAGILOOM_ADMIN_TOKEN and the other secrets, every
// other player's Lich home (entry.yaml holds their DR password in plaintext), and
// patch the shared engine in /opt/lich for everyone.
//
// Now, when the server runs as root on Linux:
//   • each account's Lich runs as its OWN unprivileged uid (allocated once, kept in
//     DATA_DIR/lich-uids.json); there's still ONE shared engine in /opt/lich, which
//     those uids can read but not write;
//   • its environment is an allowlist (no MAGILOOM_*, no Railway secrets), and since
//     it's a different uid from the server it can't read /proc/<server>/environ either;
//   • its home is chowned to that uid and 0700, so no other player's Lich can enter;
//   • the server's own files in DATA_DIR are root-only (umask 077 + a boot sweep).
//
// KILL SWITCH: MAGILOOM_LICH_ISOLATION=off in Railway puts every bit of this back to
// the old behaviour (root Lich, inherited env, no umask) without a code revert. Homes
// already handed over stay owned by their uid; root reads them regardless, so turning
// it off needs no cleanup.

/** First uid handed out. High enough to never collide with an image's system users. */
export const LICH_UID_BASE = 100000

export interface SandboxDecision { enabled: boolean; reason: string }

let decision: SandboxDecision | null = null

export function sandboxDecision(): SandboxDecision {
  if (decision) return decision
  const flag = (process.env['MAGILOOM_LICH_ISOLATION'] ?? '').trim().toLowerCase()
  if (flag === 'off' || flag === '0' || flag === 'false') {
    decision = { enabled: false, reason: 'turned off by MAGILOOM_LICH_ISOLATION' }
  } else if (process.platform !== 'linux') {
    decision = { enabled: false, reason: `not on Linux (${process.platform})` }
  } else if (typeof process.getuid !== 'function' || process.getuid() !== 0) {
    decision = { enabled: false, reason: 'server is not running as root, so it cannot switch uid' }
  } else {
    decision = { enabled: true, reason: 'each account\'s Lich runs as its own uid' }
  }
  return decision
}

/** Tests only: forget the cached decision. */
export function _resetSandboxDecision(): void { decision = null }

// ── uid allocation ──────────────────────────────────────────────────────────────

interface UidMap { next: number; users: Record<string, number> }

function uidFile(dataDir: string): string { return join(dataDir, 'lich-uids.json') }

function readUidMap(dataDir: string): UidMap {
  try {
    const raw = JSON.parse(readFileSync(uidFile(dataDir), 'utf8')) as Partial<UidMap>
    if (raw && typeof raw.next === 'number' && raw.users && typeof raw.users === 'object') {
      return { next: raw.next, users: raw.users }
    }
  } catch { /* first use, or unreadable: start over below */ }
  return { next: LICH_UID_BASE, users: {} }
}

/** This user's Lich uid; allocated (and persisted) the first time it's asked for. A
 *  uid is never reused for another user, so an old home can't be inherited. */
export function lichUidFor(dataDir: string, userId: string): number {
  const map = readUidMap(dataDir)
  const have = map.users[userId]
  if (typeof have === 'number') return have
  const used = new Set(Object.values(map.users))
  let uid = Math.max(map.next, LICH_UID_BASE)
  while (used.has(uid)) uid++
  map.users[userId] = uid
  map.next = uid + 1
  mkdirSync(dataDir, { recursive: true })
  const tmp = uidFile(dataDir) + '.tmp'
  writeFileSync(tmp, JSON.stringify(map, null, 2), { mode: 0o600 })
  renameSync(tmp, uidFile(dataDir))
  return uid
}

/** How many accounts have been given a Lich uid (for /admin). */
export function lichUidCount(dataDir: string): number {
  return Object.keys(readUidMap(dataDir).users).length
}

/** Is `uid` one of ours? (Used by the orphan sweep.) */
export function isLichUid(uid: number): boolean { return uid >= LICH_UID_BASE }

// ── environment ─────────────────────────────────────────────────────────────────

const ENV_KEEP = new Set(['PATH', 'LANG', 'LANGUAGE', 'TZ', 'TERM', 'TMPDIR'])
// Ruby / RubyGems / Bundler config from the base image (GEM_HOME, BUNDLE_GEMFILE,
// BUNDLE_APP_CONFIG, RUBY_VERSION…) and locale. Nothing of ours starts with these.
const ENV_KEEP_PREFIX = ['LC_', 'GEM_', 'BUNDLE_', 'RUBY']

/** The environment Lich gets: an allowlist of what Ruby needs, nothing of ours. */
export function lichEnv(home: string, from: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(from)) {
    if (v === undefined) continue
    if (ENV_KEEP.has(k) || ENV_KEEP_PREFIX.some(p => k.startsWith(p))) env[k] = v
  }
  env['HOME'] = home
  env['USER'] = env['LOGNAME'] = 'lich'
  return env
}

// ── ownership + modes ───────────────────────────────────────────────────────────

/** chown a tree to `uid` WITHOUT following symlinks: the scripts dir is full of links
 *  into the shared engine, and following one would hand /opt/lich to this user. */
function chownTree(root: string, uid: number, gid: number): void {
  const walk = (p: string): void => {
    let st
    try { st = lstatSync(p) } catch { return }
    try { lchownSync(p, uid, gid) } catch { /* vanished mid-walk */ }
    if (st.isDirectory() && !st.isSymbolicLink()) {
      let names: string[] = []
      try { names = readdirSync(p) } catch { return }
      for (const n of names) walk(join(p, n))
    }
  }
  walk(root)
}

// What the server itself creates in a home (lich-home.ts ensureUserScriptsDir and
// writeLichEntry): the only paths a repeat handover needs to touch.
const SERVER_MADE = ['data', 'maps', 'logs', 'temp', 'backup', 'scripts',
  join('scripts', 'profiles'), join('scripts', 'custom'), join('data', 'entry.yaml')]

/**
 * Give a user's Lich home to their uid just before launch, and make sure the dirs
 * above it can be traversed (only traversed, 0711: not listed, not read).
 *
 * The FIRST handover walks the whole tree. Nothing runs as that uid yet, so nothing
 * can be swapped mid-walk. After that the player's Lich may be running (a second
 * character on the same account), and a recursive walk as root could be raced into
 * following a freshly planted symlink. So later handovers touch only the handful of
 * paths the server creates. Mid-session writes are handed over as they happen
 * (inheritOwner).
 */
export function handOverLichHome(dataDir: string, home: string, uid: number): void {
  if (statSync(home).uid !== uid) {
    chownTree(home, uid, uid)
  } else {
    for (const rel of SERVER_MADE) {
      const p = join(home, rel)
      try {
        const st = lstatSync(p)
        if (!st.isSymbolicLink() && st.uid !== uid) lchownSync(p, uid, uid)
      } catch { /* not created yet */ }
    }
  }
  chmodSync(home, 0o700)
  // DATA_DIR/users/<id>/lich → traverse users/<id>, users and DATA_DIR itself.
  const top = resolve(dataDir)
  let dir = dirname(resolve(home))
  while (dir.length >= top.length) {
    try { chmodSync(dir, 0o711) } catch { /* not ours to change */ }
    const up = dirname(dir)
    if (up === dir) break
    dir = up
  }
}

/**
 * After the server writes `path` inside `root` (a Lich home or its scripts dir), give
 * it, and any dirs it created on the way, to whoever owns `root`. A no-op unless the
 * sandbox is on and the root has already been handed over, so it's safe everywhere.
 */
export function inheritOwner(root: string, path: string): void {
  if (!sandboxDecision().enabled) return
  let owner
  try { owner = statSync(root) } catch { return }
  if (owner.uid === 0) return
  const rel = relative(root, path)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return
  let p = path
  while (p !== root && p.length > root.length) {
    try { lchownSync(p, owner.uid, owner.gid) } catch { /* best effort */ }
    p = dirname(p)
  }
}

export interface HardenResult { changed: number; errors: string[] }

/**
 * The boot sweep: DATA_DIR, DATA_DIR/users and each DATA_DIR/users/<id> become
 * traverse-only (0711) so a Lich uid can reach its own home; every other file and dir
 * at those levels loses group/other access; every Lich home is closed to 0700. Below
 * that nothing needs touching: a 0700 dir shuts out everything inside it.
 */
export function applyDataDirModes(dataDir: string): HardenResult {
  const result: HardenResult = { changed: 0, errors: [] }
  const set = (p: string, mode: number) => {
    try {
      const st = lstatSync(p)
      if (st.isSymbolicLink()) return
      if ((st.mode & 0o777) === mode) return
      chmodSync(p, mode)
      result.changed++
    } catch (e) { result.errors.push(`${p}: ${String(e)}`) }
  }
  const tighten = (p: string) => {
    try {
      const st = lstatSync(p)
      if (st.isSymbolicLink()) return
      set(p, st.isDirectory() ? 0o700 : (st.mode & 0o700))
    } catch (e) { result.errors.push(`${p}: ${String(e)}`) }
  }
  const list = (d: string): string[] => { try { return readdirSync(d) } catch { return [] } }

  if (!existsSync(dataDir)) return result
  set(dataDir, 0o711)
  for (const name of list(dataDir)) {
    const p = join(dataDir, name)
    if (name !== 'users') { tighten(p); continue }
    set(p, 0o711)
    for (const id of list(p)) {
      const u = join(p, id)
      let st
      try { st = lstatSync(u) } catch { continue }
      if (!st.isDirectory() || st.isSymbolicLink()) { tighten(u); continue }
      set(u, 0o711)
      for (const entry of list(u)) {
        const e = join(u, entry)
        if (entry === 'lich') set(e, 0o700)
        else tighten(e)
      }
    }
  }
  return result
}

/** Boot: umask 077 for everything the server writes from now on, then the sweep.
 *  Must run before any store opens a file. No-op when the sandbox is off. */
export function hardenDataDir(dataDir: string): HardenResult | null {
  if (!sandboxDecision().enabled) return null
  process.umask(0o077)
  mkdirSync(dataDir, { recursive: true })
  return applyDataDirModes(dataDir)
}

// ── live Lich uids (for the orphan sweep) ───────────────────────────────────────

const liveUids = new Map<number, number>()

export function markLichUidLive(uid: number): void { liveUids.set(uid, (liveUids.get(uid) ?? 0) + 1) }
export function markLichUidGone(uid: number): void {
  const n = (liveUids.get(uid) ?? 0) - 1
  if (n > 0) liveUids.set(uid, n); else liveUids.delete(uid)
}
export function liveLichUids(): ReadonlySet<number> { return new Set(liveUids.keys()) }
export function liveLichProcessCount(): number {
  let n = 0
  for (const c of liveUids.values()) n += c
  return n
}

// ── symlink-safe access to a Lich home ──────────────────────────────────────────
// Once a home belongs to the player's uid, their Lich can replace any dir in it with
// a symlink, e.g. logs/ → /data. The server is still root, so anything it reads,
// writes or deletes in a home must first prove the REAL path is still inside that
// home. The home itself can't be swapped: its parent is root's.

/** Does `p` (or, if it doesn't exist yet, its nearest existing ancestor) really sit
 *  inside `root` once every symlink is resolved? */
export function realInside(root: string, p: string): boolean {
  let base: string
  try { base = realpathSync(root) } catch { return false }
  let cur = resolve(p)
  for (;;) {
    try {
      const real = realpathSync(cur)
      return real === base || real.startsWith(base + sep)
    } catch { /* doesn't exist yet: judge by its parent */ }
    const up = dirname(cur)
    if (up === cur) return false
    cur = up
  }
}

export function assertInside(root: string, p: string): void {
  if (!realInside(root, p)) throw new Error('Path is not inside the Lich home')
}

/** Write a file in a Lich home: refuses a path that escapes it, and never writes
 *  THROUGH a symlink planted at the file's own name (O_NOFOLLOW). */
export function writeInside(root: string, path: string, data: string, mode = 0o600): void {
  // The DIR must really be inside. The file itself may be a planted link: it is
  // removed (unlink drops the link, never its target) and replaced with a real file.
  assertInside(root, dirname(path))
  try { if (lstatSync(path).isSymbolicLink()) unlinkSync(path) } catch { /* absent */ }
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0)
  const fd = openSync(path, flags, mode)
  try { writeSync(fd, data) } finally { closeSync(fd) }
}
