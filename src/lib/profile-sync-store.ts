import { EventEmitter } from 'events'
import { createHash, randomBytes, timingSafeEqual } from 'crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { join } from 'path'

// ── GitHub → Lantern Lich-file sync (per account, opt-in) ───────────────────────
// Lets a user keep their <Char>-setup.yaml files (profiles/) and their own .lic
// scripts (custom/) in their own GitHub repo and have a workflow there push them
// here on every merge. While sync is ON the repo is the source of truth: each push
// overwrites the matching files in the user's script dir, and those files are
// locked against edits from Lantern so the next push can't silently throw an edit
// away.
//
// Auth is a per-account SYNC TOKEN, separate from the login token: it is stored as
// a GitHub Actions secret, so it must only be able to do this one thing. Format
// `mlps_<accountId>_<64 hex>` — the id says whose record to check, and only the
// SHA-256 of the secret is stored, so a leaked settings dir can't push. Rotating it
// replaces the hash (the old token stops working at once).
//
// OFF by default. Turning it off keeps the token (so turning it back on doesn't
// mean re-pasting a secret) but refuses pushes and unlocks every file.

export interface SyncRecord {
  at:      number
  commit?: string
  repo?:   string
  /** Files written by this push, as "profiles/<name>" / "custom/<name>". Records
   *  from before custom/ sync hold bare profile names; normalize() reads those as
   *  profiles/. */
  files:   string[]
}

export type SyncDir = 'profiles' | 'custom'

/** A stored or asked-about path in canonical form: forward slashes, and a bare
 *  name (the pre-custom/ record format) meaning profiles/<name>. */
const normalize = (rel: string): string => {
  const r = rel.trim().replace(/\\/g, '/')
  return r.includes('/') ? r : `profiles/${r}`
}

export interface ProfileSyncStatus {
  enabled:         boolean
  hasToken:        boolean
  tokenHint?:      string   // last 4 hex chars, so the UI can say which token is live
  tokenCreatedAt?: number
  lastSync?:       SyncRecord
  /** Files currently locked to the repo, as "profiles/<name>" / "custom/<name>"
   *  (empty while sync is off). */
  managed:         string[]
}

interface Persisted {
  enabled:         boolean
  tokenHash?:      string
  tokenHint?:      string
  tokenCreatedAt?: number
  lastSync?:       SyncRecord
}

export const SYNC_TOKEN_RE = /^mlps_([a-z0-9]+)_([0-9a-f]{64})$/

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex')

export class ProfileSyncStore extends EventEmitter {
  private data: Persisted = { enabled: false }
  private readonly file: string

  constructor(userDir: string) {
    super()
    this.file = join(userDir, 'profile-sync.json')
    try {
      if (existsSync(this.file)) this.data = { enabled: false, ...JSON.parse(readFileSync(this.file, 'utf8')) }
    } catch { /* corrupt → start off */ }
  }

  private save(): void {
    mkdirSync(join(this.file, '..'), { recursive: true })
    const tmp = this.file + '.tmp'
    writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 })
    renameSync(tmp, this.file)
    this.emit('changed', this.status())
  }

  status(): ProfileSyncStatus {
    const d = this.data
    return {
      enabled:  d.enabled,
      hasToken: !!d.tokenHash,
      ...(d.tokenHint ? { tokenHint: d.tokenHint, tokenCreatedAt: d.tokenCreatedAt } : {}),
      ...(d.lastSync ? { lastSync: { ...d.lastSync, files: d.lastSync.files.map(normalize) } } : {}),
      managed: d.enabled ? (d.lastSync?.files ?? []).map(normalize) : [],
    }
  }

  setEnabled(on: boolean): ProfileSyncStatus {
    this.data.enabled = !!on
    this.save()
    return this.status()
  }

  /** Mint a new sync token for `accountId`, replacing any previous one. Returned once. */
  rotateToken(accountId: string): string {
    const secret = randomBytes(32).toString('hex')
    this.data.tokenHash = sha256(secret)
    this.data.tokenHint = secret.slice(-4)
    this.data.tokenCreatedAt = Date.now()
    this.save()
    return `mlps_${accountId}_${secret}`
  }

  revokeToken(): ProfileSyncStatus {
    delete this.data.tokenHash; delete this.data.tokenHint; delete this.data.tokenCreatedAt
    this.save()
    return this.status()
  }

  /** Does `secret` (the hex part of a sync token) match the stored hash? */
  verify(secret: string): boolean {
    const want = this.data.tokenHash
    if (!want) return false
    const a = Buffer.from(sha256(secret), 'hex'), b = Buffer.from(want, 'hex')
    return a.length === b.length && timingSafeEqual(a, b)
  }

  get enabled(): boolean { return this.data.enabled }

  /** Is `rel` ("profiles/<name>" or "custom/<name>") currently owned by the repo? */
  isManaged(rel: string): boolean {
    if (!this.data.enabled) return false
    if (!/^(profiles|custom)[\\/][^\\/]+$/.test(rel.trim())) return false
    const want = normalize(rel).toLowerCase()
    return (this.data.lastSync?.files ?? []).some(f => normalize(f).toLowerCase() === want)
  }

  /** Each push is a full snapshot of the repo's synced files, so it REPLACES the list. */
  recordSync(rec: SyncRecord): void {
    this.data.lastSync = rec
    this.save()
  }
}
