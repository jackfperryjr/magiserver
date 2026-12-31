import { join } from 'path'
import { SettingsStore } from './lib/settings-store'
import { BroadcastBus } from './lib/broadcast-bus'
import { HoldingsStore } from './lib/holdings-store'
import { MissionBoard } from './lib/mission-board'
import { ProfileSyncStore } from './lib/profile-sync-store'

// ── Per-user data isolation ─────────────────────────────────────────────────────
// The desktop app kept ONE settings.json for a single person (holding several
// Simu accounts). A multi-user server must isolate users: each gets their own
// directory under DATA_DIR/users/<id>/ with their own settings/passwords/
// characters, their own multi-box broadcast bus (a user links THEIR characters,
// never a stranger's), and their own logs.
//
// The world MAP is deliberately NOT here — it's a single shared database so every
// explorer's mapping accumulates into one community map, exactly like the desktop
// "shared map DB". Pass the global MapStore into Session separately.
//
// Scaling: this is plain JSON, one small file per user — fine for 500+ users. No
// Postgres needed; revisit only if settings ever grow relational.

export interface UserContext {
  userId:    string
  dir:       string
  settings:  SettingsStore
  broadcast: BroadcastBus
  /** Account inventory: every character's last INVENTORY LIST / VAULT report. */
  holdings:  HoldingsStore
  /** Opt-in GitHub → profiles/ sync (shared by the HTTP push route and sessions). */
  profileSync: ProfileSyncStore
  /** Live status of every character this user has in game, for mission control. */
  mission: MissionBoard
}

export class UserRegistry {
  // Cached so concurrent sessions for the SAME user (phone + desktop at once)
  // share one in-memory SettingsStore — otherwise both would read-modify-write
  // settings.json and clobber each other.
  private readonly cache = new Map<string, UserContext>()

  constructor(private readonly baseDir: string) {}

  /** A filesystem-safe, stable id. Empty/anonymous collapses to "default". */
  static normalize(id: string): string {
    return id.trim().toLowerCase().replace(/[^a-z0-9._-]/g, '_') || 'default'
  }

  get(userId: string): UserContext {
    const id = UserRegistry.normalize(userId)
    let ctx = this.cache.get(id)
    if (!ctx) {
      const dir = join(this.baseDir, 'users', id)
      const settings = new SettingsStore(dir)
      // NOTE: the LogStore is deliberately NOT here. Logging is per character, and
      // one user can run several characters at once (multi-box / link), each in its
      // own Session — a shared store would let one session's setChar redirect the
      // other's writes and one character's toggle silently flip the other's. Each
      // Session owns a LogStore pointed at this same `dir`, so the files still land
      // in one per-user logs/ directory.
      // The account inventory is per USER on purpose, and shared by every session
      // that user has: it is the one thing here meant to be read from a different
      // character than the one that wrote it.
      ctx = {
        userId: id, dir, settings, broadcast: new BroadcastBus(dir), holdings: new HoldingsStore(dir),
        profileSync: new ProfileSyncStore(dir), mission: new MissionBoard(),
      }
      this.cache.set(id, ctx)
    }
    return ctx
  }

  dispose(): void {
    for (const c of this.cache.values()) c.broadcast.dispose()
    this.cache.clear()
  }
}
