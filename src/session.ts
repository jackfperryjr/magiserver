import { join } from 'path'
import { LichManager, LichConnection } from './lib/lich-manager'
import { GameConnection } from './lib/game-connection'
import { CharGenConnection } from './lib/chargen'
import { CmdScriptEngine } from './lib/cmd-script-engine'
import { MapStore, type StoredZone } from './lib/map-store'
import type { HoldingsDoc, HoldingsPut } from './lib/holdings-store'
import { getRewards, setRewards, runRewardsNow, type RewardsConfig } from './rewards-cron'
import { LogStore, logSlug } from './lib/log-store'
import { sgeAuth, type SGELaunchKey } from './lib/sge-auth'
import {
  getAvatar, publishAvatar, deleteAvatar, isAvatarServiceEnabled,
} from './lib/avatar-service'
import { ensurePortrait } from './lib/portrait-service'
import { encryptString, decryptString, isEncryptionAvailable } from './crypto'
import type { UserContext } from './user-context'
import type { PortAllocator } from './port-allocator'
import type { MessageHub } from './message-hub'
import { TriggerEngine, DEFAULT_PUSH, type NotifRule, type PushConfig } from './trigger-engine'
import { provisionLichHome, ensureUserScriptsDir, sharedLichRoot, writeLichEntry, userLichHome } from './lich-home'
import { sandboxDecision, lichUidFor, handOverLichHome, lichEnv } from './lib/lich-sandbox'
import type { LichDirs } from './lib/lich-manager'
import { reportSecurityProblem } from './security-watch'
import { listLichLogs, readLichLog, deleteLichLog } from './lib/lich-log-store'
import { effectiveLimits, resolveRetentionDays, graceRemainingMs, type TierInfo, type TierState } from './lib/tiers'
import type { AccountStore } from './accounts'
import { listFiles, readFile, writeFile, deleteFile } from './lich-files'
import type { ProfileSyncStatus } from './lib/profile-sync-store'
import { notify, isPushReady, subscriptionCount } from './push'
import { ActionPromptWatch, type ShownPrompt } from './action-prompt-watch'
import { CharStatusTracker } from './lib/char-status'
import { notify as notifyDiscord, discordConfigured } from './discord-notify'
import { checkLichUpdate } from './lib/lich-version'

// Open Lich version-bump PRs (opened nightly by lich-update-check.yml).
const LICH_UPDATE_PRS = 'https://github.com/jackfperryjr/magiserver/pulls?q=is%3Apr+is%3Aopen+label%3Alich-update'

/** Sends an event to the connected client (replaces mainWindow.webContents.send). */
export type Emit = (channel: string, ...args: unknown[]) => void

/** Server-global singletons injected into every session. */
export interface ServerContext {
  map: MapStore          // shared community world-map (see user-context.ts)
  ports: PortAllocator   // Lich frontend-port pool (multi-instance support)
  hub: MessageHub        // server-global messaging presence + router (message-hub.ts)
  dataDir: string
  // Plan lookup for storage limits. Null when the account layer is off, in which
  // case every session is treated as free — the conservative default, so a
  // misconfigured deploy can't hand out paid retention.
  accounts?: AccountStore | null
}

/**
 * One Session == one authenticated client == what a single Electron window did in
 * index.ts. The game connection, Lich process, script engine, and trigger engine
 * are per-session; settings / broadcast / logging come from the per-USER context
 * (UserContext), and the world map is a server-global singleton.
 *
 * The client drives this over WebSocket: `invoke(channel, args)` mirrors
 * ipcMain.handle, and `emit(channel, ...)` mirrors webContents.send.
 */
export class Session {
  private readonly gameConn = new GameConnection()
  // DragonRealms' character generator — its own socket, independent of gameConn
  // (see lib/chargen.ts). Open only while a client sits on the creation screen.
  private readonly charGen  = new CharGenConnection()
  private readonly lichConn = new LichConnection()
  private readonly lichMgr  = new LichManager()
  private readonly cmdEngine: CmdScriptEngine
  private readonly triggers: TriggerEngine
  private readonly prompts: ActionPromptWatch
  // Mission control: this character's live status, posted to the account's board.
  private readonly mission = new CharStatusTracker()
  private missionTimer: ReturnType<typeof setTimeout> | null = null
  private missionTick: ReturnType<typeof setInterval> | null = null
  private readonly lichLogBuffer: string[] = []
  // Per-session (not per-user): logging is a per-character setting and one user can
  // play several characters concurrently. Writes into this user's shared logs/ dir.
  private readonly log: LogStore

  private charName = ''
  private lichPort: number | null = null   // allocated only while Lich is running

  // Every attached client (WebSocket) that should receive this session's events.
  // Usually one, but several when devices WATCH the same session — events broadcast
  // to all, so a newcomer mirrors the stream instead of stealing it.
  private readonly clients = new Set<Emit>()
  // Recent raw game chunks, replayed to a freshly-attaching WATCH client so it sees
  // the current room/vitals/scrollback instead of a blank screen until next activity.
  private readonly recentOutput: string[] = []
  // The room name + description are only sent on room CHANGE, so in a long session
  // they scroll out of recentOutput — unlike objs/players/exits, which the game
  // re-sends often. Keep the latest chunk carrying each so a reattaching or watching
  // client can repopulate the room panel instead of showing exits/objs with no name.
  private stickyRoomName: string | null = null
  private stickyRoomDesc: string | null = null
  // …and the <nav rm='NNNN'/> that identifies it. Without this an attaching client
  // gets a room with a name and a description but no id, so its automapper has to
  // fall back to content matching for the room it is standing in — which is exactly
  // where two identical wilderness rooms become indistinguishable. Sent first,
  // matching the live order (<nav> leads the room feed on arrival).
  private stickyRoomNav: string | null = null

  // Per-session SGE login continuation (each user logs in independently).
  private pendingSelectInstance:  ((code: string) => Promise<unknown>) | null = null
  private pendingSelectCharacter: ((id: string) => Promise<SGELaunchKey>) | null = null
  // Drops the open SGE socket without requesting a launch key — see selectCharacter's
  // headless branch, where Lich performs the login instead of us.
  private pendingSelectClose:     (() => void) | null = null
  private lichReadyDetected = false
  // Held only between login() and selectCharacter() so headless Lich can write its
  // saved-login entry.yaml; cleared right after (never persisted in the session).
  private loginPassword: string | null = null

  constructor(
    private readonly user: UserContext,
    private readonly server: ServerContext,
  ) {
    const s = this.user.settings
    this.log = new LogStore(this.user.dir)
    this.cmdEngine = new CmdScriptEngine(
      () => s.get('scriptDir') || join(this.user.dir, 'scripts'),
    )
    // Server-side alert evaluation → Web Push (fires even when the PWA is closed).
    // Command-trigger auto-run stays OFF so the renderer stays authoritative and
    // commands don't double-fire; see trigger-engine.ts.
    this.triggers = new TriggerEngine(
      () => {
        const all = s.getAll() as unknown as { notifRules?: NotifRule[]; push?: PushConfig }
        return {
          notifRules: all.notifRules ?? [],
          triggers:   s.getCharSettings(this.charName).triggers,
          push:       all.push ?? DEFAULT_PUSH,
          charName:   this.charName,
        }
      },
      (cmd) => { this.prompts.command(cmd); this.gameConn.send(cmd); this.emit('game:sent', cmd) },
      { userId: this.user.userId, autoRunCommandTriggers: false },
    )
    this.prompts = new ActionPromptWatch({
      config: () => {
        const all = s.getAll() as unknown as { actionPrompts?: { enabled?: boolean }; actionPromptIgnores?: string[] }
        return { enabled: all.actionPrompts?.enabled !== false, ignores: all.actionPromptIgnores ?? [], self: this.charName }
      },
      show:     (p) => this.emit('action-prompt:show', p),
      clear:    (key) => this.emit('action-prompt:clear', key),
      alert:    (p) => this.alertActionPrompt(p),
      attached: () => this.hasClients(),
    })
    this.wireEvents()
  }

  // This session's client id (the `conn` half of its gateway key). A game-prompt push
  // carries it so tapping the push on another device can watch this session and
  // answer there (the client's App.tsx).
  private conn = ''
  setConn(conn: string): void {
    if (conn === this.conn) return
    // Adoption re-keys a running session: move its mission-control card with it.
    const posted = this.conn !== '' && this.user.mission.has(this.conn)
    if (posted) this.user.mission.remove(this.conn)
    this.conn = conn
    if (posted) this.missionPublish(true)
  }

  // ── Mission control ─────────────────────────────────────────────────────────────
  // The tracker reads every chunk; the board hears about it at most once a second.

  private missionConnected(): void {
    this.mission.connected()
    if (this.charName) this.mission.setName(this.charName)
    if (!this.missionTick) {
      this.missionTick = setInterval(() => {
        if (this.mission.tick()) this.missionPublish()
        else if (this.user.mission.has(this.conn)) this.missionPublish()   // roundtime ends, mode ages
      }, 30_000)
    }
    this.missionPublish()
  }

  private missionPublish(now = false): void {
    if (!this.conn || !this.charName || !this.isGameConnected()) return
    const post = () => { this.missionTimer = null; if (this.charName && this.isGameConnected()) this.user.mission.update(this.conn, this.mission.snapshot()) }
    if (now) { if (this.missionTimer) clearTimeout(this.missionTimer); post(); return }
    if (!this.missionTimer) this.missionTimer = setTimeout(post, 1000)
  }

  private missionEnded(): void {
    if (this.missionTimer) { clearTimeout(this.missionTimer); this.missionTimer = null }
    if (this.missionTick) { clearInterval(this.missionTick); this.missionTick = null }
    this.mission.disconnected()
    if (this.conn) this.user.mission.remove(this.conn)
  }

  /** Reach the player away from the app about a game prompt: Web Push to their
   *  devices, and Discord when they've switched it on (operators only: the webhook
   *  is the server operator's own channel). */
  private alertActionPrompt(p: ShownPrompt): void {
    const all = this.user.settings.getAll() as unknown as { push?: PushConfig & { actionPrompt?: boolean }; actionPrompts?: { discord?: boolean } }
    const who = this.charName || 'Your character'
    const title = p.test ? 'Test: the game is asking for a reply' : p.urgent ? `${who}: urgent message, reply needed`
      : p.stillRepeating ? `${who}: the game is still asking`
      : p.escalating ? `${who}: the game keeps asking` : `${who}: the game is asking for a reply`
    // Some prompts don't say what they want; then there's no reply to suggest.
    const reply = p.command ? `\nReply: ${p.command}` : ''
    if (all.push?.enabled && all.push.actionPrompt !== false) {
      const url = this.conn ? `./?prompt=${encodeURIComponent(this.conn)}` : undefined
      void notify({ title, body: `${p.text}${reply}`, tag: 'action-prompt', url }, this.user.userId)
    }
    if (all.actionPrompts?.discord && this.isAdmin()) {
      const plain = (t: string) => t.replace(/[`*_~|>\\]/g, '')
      const seen = p.seen > 1 ? ` (seen ${p.seen}×)` : ''
      const discordReply = p.command ? `\nReply: \`${plain(p.command)}\`` : ''
      notifyDiscord(`⚠️ **${plain(title)}**${seen}\n> ${plain(p.text)}${discordReply}`)
    }
  }

  /** Point the log at `charName` and resolve that character's logging flag. */
  private applyLogging(charName: string): void {
    this.log.setChar(charName)
    this.log.setEnabled(this.user.settings.getCharSettings(charName).logging)
  }

  private lichLog(line: string): void {
    this.lichLogBuffer.push(line)
    if (this.lichLogBuffer.length > 200) this.lichLogBuffer.shift()
    this.emit('lich:log', line)
  }

  // ── Event wiring (mirrors setupIpcHandlers' *.on(...) blocks) ────────────────
  private wireEvents(): void {
    const { broadcast } = this.user
    const log = this.log
    const { map } = this.server

    this.lichMgr.on('log',    (l: string) => this.lichLog(l))
    this.lichMgr.on('status', (s: string) => this.emit('lich:status', s))
    this.lichMgr.on('error',  (m: string) => { this.lichLog('[error] ' + m); this.emit('lich:error', m) })
    this.lichMgr.on('ready',  (port: number) =>
      this.lichLog('[lich] Lich ready on port ' + port + ' -- ;commands route through main connection'))

    this.cmdEngine.on('send',   (cmd: string)   => { this.prompts.command(cmd); this.gameConn.send(cmd); this.emit('game:sent', cmd) })
    this.cmdEngine.on('echo',   (text: string)  => this.emit('script:output', text))
    this.cmdEngine.on('status', (info: unknown) => this.emit('script:status', info))
    this.cmdEngine.on('error',  (msg: string)   => { this.lichLog('[script] ' + msg); this.emit('script:output', msg) })

    broadcast.on('command', (cmd: string) => this.emit('broadcast:incoming', cmd))
    // A report filed by ANY of this user's sessions reaches all of them — that is how
    // a character sees what another one, logged in elsewhere, has just recorded.
    this.user.holdings.on('changed', this.onHoldingsChanged)
    this.user.profileSync.on('changed', this.onProfileSyncChanged)
    map.on('zoneChanged',   (zone: StoredZone) => this.emit('map:zone-changed', zone))

    this.charGen.on('connected', ()          => this.emit('chargen:connected'))
    this.charGen.on('data',      (t: string) => this.emit('chargen:data', t))
    this.charGen.on('error',     (e: string) => { this.lichLog('[chargen] Error: ' + e); this.emit('chargen:error', e) })
    this.charGen.on('closed',    ()          => this.emit('chargen:closed'))

    this.gameConn.on('log',          (l: string) => this.lichLog('[game] ' + l))
    this.gameConn.on('connected',    () => { this.prompts.connected(); this.missionConnected(); this.lichLog('[game] Connected'); this.emit('game:connected'); this.syncPresence() })
    // Any drop — link death, a /quit in game, Lich exiting under us — ends the whole
    // session, not just the socket, so Lich and its pooled port are released for the
    // next connect. endSession() emits 'game:disconnected' and syncs presence, and is
    // a no-op when this drop CAME from it.
    this.gameConn.on('disconnected', () => { this.lichLog('[game] Disconnected'); this.endSession() })
    this.gameConn.on('error',        (e: string) => { this.lichLog('[game] Error: ' + e); this.emit('game:error', e) })
    this.gameConn.on('data',         (r: string) => {
      this.recentOutput.push(r)
      if (this.recentOutput.length > 200) this.recentOutput.shift()
      // Remember the latest room name / description chunks (see stickyRoom* above).
      // Name rides the room streamWindow's " - <Room>" subtitle (or a room-name
      // component); description is the room-desc component.
      if (/subtitle=['"] - /.test(r) || /id=['"]room name['"]/.test(r)) this.stickyRoomName = r
      if (/id=['"]room desc['"]/.test(r)) this.stickyRoomDesc = r
      // Only a nav that actually carries an id: a bare <nav/> means "this room has
      // no id", which is live information, not something to replay later.
      if (/<nav\b[^>]*\brm=['"]?\d+/.test(r)) this.stickyRoomNav = r
      this.emit('game:data', r)
      this.cmdEngine.feed(r)
      this.triggers.feed(r)   // server-side alert eval → push
      this.prompts.feed(r)    // action prompts → attached clients, push, Discord
      this.mission.feed(r); this.missionPublish()   // mission control card
      log.write(r)   // text log + structured sidecar; no-ops when logging is off
      if (!this.lichReadyDetected) {
        const charMatch = /<app[^>]+char=["']([^"']+)["']/.exec(r)
        if (charMatch) {
          this.lichReadyDetected = true
          this.charName = charMatch[1]
          this.mission.setName(charMatch[1])
          this.missionPublish()
          this.applyLogging(charMatch[1])   // per-character log file + flag
          this.cmdEngine.setContext({ charname: charMatch[1] })
          this.lichLog('[lich] Character data received -- Lich ready')
          this.emit('lich:status', 'ready')
          this.syncPresence()   // Lich sessions learn the name here (after 'connected')
        }
      }
    })
  }

  /** Broadcast an event to EVERY attached client (multi-viewer / watch mode). */
  // Held as a property so dispose() can remove exactly this listener: the store
  // outlives the session (it is cached per user), and a dead session left subscribed
  // would be kept alive by it and sent every change for good.
  private readonly onHoldingsChanged = (doc: HoldingsDoc): void => this.emit('holdings:changed', doc)
  // A push landed (or sync was toggled/rotated from another device): every open
  // session of this account refreshes its file list + lock badges.
  private readonly onProfileSyncChanged = (s: ProfileSyncStatus): void =>
    this.emit('profile-sync:changed', { available: true, ...s })

  private emit(channel: string, ...args: unknown[]): void {
    for (const c of this.clients) c(channel, ...args)
  }

  /**
   * Attach a client (WebSocket) and replay current state to IT ONLY (not the others),
   * then return a detach fn. `replayOutput` re-sends the recent game scrollback — set
   * for a WATCH attach (a fresh viewer that needs context) and for a client returning
   * to its own session after watching, but not for an ordinary reconnect of the
   * session's own client, which would just duplicate its output. Scrollback carries a
   * second `replayed` arg so the client can show it without firing triggers on it.
   * With `batch` (the client asked for it) the room and scrollback go as ONE
   * `game:dataBatch` message, so the client refills its screen in one render
   * instead of one per chunk; older clients keep getting a game:data per chunk.
   */
  addClient(emit: Emit, replayOutput = false, batch = false): () => void {
    this.clients.add(emit)
    for (const line of this.lichLogBuffer) emit('lich:log', line)
    emit(this.gameConn.getStatus() === 'connected' ? 'game:connected' : 'game:disconnected')
    emit('lich:status', this.lichMgr.getStatus())
    // Repopulate the sticky room name/description for EVERY attaching client — a
    // fresh watcher, or our own client after a reload — since these aren't carried
    // by the frequently-refreshed recentOutput. De-duped in case one chunk held both.
    // Sent before the scrollback so any newer objs/exits in it still layer on top.
    const seen = new Set<string>()
    const chunks: string[] = []
    for (const chunk of [this.stickyRoomNav, this.stickyRoomName, this.stickyRoomDesc]) {
      if (chunk && !seen.has(chunk)) { seen.add(chunk); chunks.push(chunk) }
    }
    if (replayOutput) chunks.push(...this.recentOutput)
    if (batch) { if (chunks.length) emit('game:dataBatch', chunks, true) }
    else for (const c of chunks) emit('game:data', c, true)
    // An unanswered prompt — typically the one a push notification was just tapped
    // for — opens in the attaching client.
    const pending = this.prompts.pendingPrompt()
    if (pending) emit('action-prompt:show', pending)
    return () => { this.clients.delete(emit) }
  }

  /** True while any client is attached; the gateway starts the grace/keepalive timer
   *  only once the last one detaches. */
  hasClients(): boolean { return this.clients.size > 0 }

  /** How many clients/devices are attached (for the metrics dashboard). */
  clientCount(): number { return this.clients.size }

  /** The connected character's name (for the watch-session picker labels). */
  getCharName(): string { return this.charName }

  /** Whether the DR game socket is live — the gateway keeps abandoned sessions
   *  alive (so push keeps firing and a reopened app resumes) only while this holds. */
  isGameConnected(): boolean { return this.gameConn.getStatus() === 'connected' }

  /**
   * Whether this session is holding (or actively establishing) a DR connection.
   *
   * The gateway builds ONE Session per WebSocket the moment a client connects, long
   * before anyone logs in — so "a Session exists" says nothing about whether anyone
   * is playing. This is the flag that does: set when a character connect begins,
   * cleared by endSession(). The metrics endpoints list only sessions where this or
   * isGameConnected() holds, so an app parked on the login screen (or one that just
   * disconnected) stops showing up as a phantom "(logging in…)" row.
   */
  isSessionActive(): boolean { return this.gameSessionActive }
  private gameSessionActive = false

  /** Push an event to every client attached to this session (all of a character's
   *  devices). The MessageHub calls this to deliver cross-session messages/presence. */
  deliver(channel: string, ...args: unknown[]): void { this.emit(channel, ...args) }

  /** Web-push an incoming Magiloom message to this character's devices — but only when
   *  the app is CLOSED (no client attached), since an open app gets the in-app toast.
   *  Gated by the user's push opt-in (Settings → Notifications → Direct messages). The
   *  MessageHub calls this on the recipient's session(s). Mirrors trigger-engine's
   *  conversation push, keyed to this user so only their devices are pinged. */
  maybePushMessage(fromName: string, body: string): void {
    if (this.hasClients()) return
    const push = (this.user.settings.getAll() as unknown as { push?: PushConfig }).push
    if (!push?.enabled || !push.message) return
    const text = body.length > 140 ? body.slice(0, 139) + '…' : body
    void notify({ title: `Message from ${fromName}`, body: text, tag: 'msg-' + fromName.toLowerCase() }, this.user.userId)
  }

  // The character name currently registered with the MessageHub (empty = offline for
  // messaging). Tracked separately from charName so a name change or a disconnect
  // re-points presence correctly.
  private registeredName = ''

  /** Keep the messaging presence registry in step with this session's identity: a
   *  character is "online" for messaging exactly while its game socket is up under a
   *  known name. Safe to call repeatedly (connect, character detected, disconnect). */
  private syncPresence(): void {
    const name = this.isGameConnected() ? this.charName : ''
    if (name === this.registeredName) return
    if (this.registeredName) this.server.hub.deregister(this.registeredName, this)
    this.registeredName = name
    if (name) this.server.hub.register(name, this)
  }

  // ── Request/response router (mirrors every ipcMain.handle) ───────────────────
  async invoke(channel: string, args: unknown[]): Promise<unknown> {
    const s = this.user.settings
    const a = args as unknown[]
    switch (channel) {
      // app / window / updater — desktop-only chrome; harmless no-ops on server
      case 'app:version':        return process.env['MAGILOOM_VERSION'] ?? '0.0.0'
      case 'app:open-external':  return
      case 'window:minimize':
      case 'window:maximize':
      case 'window:close':       return
      case 'window:is-maximized': return false
      case 'updater:check':
      case 'updater:install':    return

      // settings
      case 'settings:get-all':   return s.getAll()
      case 'settings:patch': {
        const p = a[0] as Record<string, unknown> | undefined
        s.patch(p ?? {})
        return
      }
      case 'settings:get-char':   return s.getCharSettings(a[0] as string)
      case 'settings:patch-char': {
        const name = a[0] as string
        const partial = a[1] as Record<string, unknown> | undefined
        s.patchCharSettings(name, partial as never)
        // Toggling logging takes effect immediately, but only for the character
        // this session is actually playing — saving settings for another of the
        // user's characters (or from another device) must not touch this log.
        if (partial && 'logging' in partial && this.log.currentChar() === logSlug(name)) {
          this.log.setEnabled(s.getCharSettings(name).logging)
        }
        return
      }

      // game logs — the PWA's only way to reach them (they live on the server).
      // Confined to this user's logs/ dir and name-jailed in log-store.ts.
      // What this account's plan allows, so the client can render its retention
      // control and its "download before this expires" warning with real numbers
      // instead of guessing. Read-only — the limits are enforced server-side.
      case 'account:limits': return this.tierInfo()

      case 'logs:list':   return this.log.listFiles()
      case 'logs:read':   return this.log.readFile(a[0] as string)
      case 'logs:delete': return this.log.deleteFile(a[0] as string)

      // LICH's own session logs, which are a different set from the above: Lich writes
      // them itself, per character and date, inside this user's Lich home. They were
      // previously reachable only through the account-gated /logs HTTP route used by
      // the web analyzer, which left the app with no way to see or clear them at all.
      // Path-jailed in lich-log-store.ts; the home is derived from the user id, never
      // from anything the caller sends.
      case 'lich:list-logs':
        return listLichLogs(this.lichHomeDir(), {
          xmlOnly: (a[0] as boolean | undefined) ?? false,
          limit: 400,
        })
      case 'lich:read-log':   return readLichLog(this.lichHomeDir(), a[0] as string)
      case 'lich:delete-log': return deleteLichLog(this.lichHomeDir(), a[0] as string)

      // avatars / portraits. Publishing/removing a shared avatar is gated to the
      // character you're actually connected as — you must be logged in to DR to set
      // your avatar, and can't claim/alter a name you don't play. (The avatar service
      // itself only binds names to accounts TOFU-style; this adds character-level proof
      // on the app path.) portrait:generate stays open — it renders portraits for
      // anyone you LOOK at, not just yourself.
      case 'avatar:enabled': return isAvatarServiceEnabled()
      case 'avatar:get':     return getAvatar(a[0] as string)
      case 'avatar:publish':
        if (!this.isSelf(a[0] as string)) return { ok: false, error: 'Connect as this character to set its avatar.' }
        return publishAvatar(s, a[0] as string, a[1] as string)
      case 'avatar:delete':
        if (!this.isSelf(a[0] as string)) return { ok: false, error: 'Connect as this character to change its avatar.' }
        return deleteAvatar(s, a[0] as string)
      case 'portrait:generate': return ensurePortrait(a[0] as string, a[1] as string)

      // auth / passwords
      case 'auth:save-password': {
        if (!isEncryptionAvailable()) return
        s.savePassword(a[0] as string, encryptString(a[1] as string))
        return
      }
      case 'auth:get-password': {
        const b64 = s.getPasswordB64(a[0] as string)
        return b64 ? decryptString(b64) : null
      }
      case 'auth:forget-password': return s.forgetPassword(a[0] as string)
      case 'auth:forget-account':  return s.forgetAccount(a[0] as string)
      case 'auth:login':            return this.login(a[0] as string, a[1] as string)
      case 'auth:select-instance':  return this.selectInstance(a[0] as string)
      case 'auth:select-character': return this.selectCharacter(a[0] as string, a[1] as string, a[2] as string, a[3] as boolean | undefined)

      // character creation (mirrors the desktop's chargen ipc handlers)
      case 'chargen:start': return this.startCharGen()
      case 'chargen:send':
        // No generator behind this session — it ended, or the session was rebuilt
        // after the client was away past the grace window. Say so, so the creation
        // screen shows "ended" instead of swallowing commands.
        if (!this.charGen.isOpen()) { this.emit('chargen:closed'); return }
        this.charGen.send(String(a[0] ?? ''))
        return
      case 'chargen:stop': this.charGen.disconnect(); return

      // lich
      case 'lich:get-log':     return this.lichLogBuffer.slice()
      // On the server, Lich availability is the shared install, not a local path —
      // report its lich.rbw so the client's "Connect with Lich" toggle knows.
      case 'lich:detect-path': { const r = sharedLichRoot(); return r ? join(r, 'lich.rbw') : '' }
      // Lich update banner on the login screen — admins only. Players can't update the
      // shared install; it moves with the Dockerfile pin, so point at the bump PR.
      case 'lich:update-info': {
        const r = sharedLichRoot()
        if (!r || !this.isAdmin()) return null
        const info = await checkLichUpdate(join(r, 'lich.rbw'))
        return info && { ...info, managed: { prsUrl: LICH_UPDATE_PRS } }
      }
      case 'lich:stop':        this.stopLich(); return
      case 'lich:launch-sidecar':
        return { ok: false, error: 'Use the Lich path in Settings to enable Lich at login.' }

      // lich file management — the PWA uploads/edits setup.yaml + custom scripts.
      // Confined to this user's profiles/ + custom/ dirs (see lich-files.ts).
      case 'lich:list-files':  return listFiles(this.userScriptsDir())
      case 'lich:read-file':   return readFile(this.userScriptsDir(), a[0] as string)
      case 'lich:write-file':  this.assertNotSynced(a[0] as string); return writeFile(this.userScriptsDir(), a[0] as string, a[1] as string)
      case 'lich:delete-file': this.assertNotSynced(a[0] as string); return deleteFile(this.userScriptsDir(), a[0] as string)

      // GitHub → profiles sync (opt-in, account-only). The push itself arrives over
      // HTTP (profile-sync-route.ts); these just manage it from Lantern.
      case 'profile-sync:status':       return this.profileSyncStatus()
      case 'profile-sync:set-enabled':  this.requireAccountId(); this.user.profileSync.setEnabled(!!a[0]); return this.profileSyncStatus()
      case 'profile-sync:rotate-token': return { token: this.user.profileSync.rotateToken(this.requireAccountId()) }
      case 'profile-sync:revoke-token': this.requireAccountId(); this.user.profileSync.revokeToken(); return this.profileSyncStatus()

      // native .cmd script engine
      case 'script:list':        return this.cmdEngine.list()
      case 'script:running':     return this.cmdEngine.running()
      case 'script:default-dir': return join(this.user.dir, 'scripts')
      case 'script:run':         return this.cmdEngine.run(a[0] as string, (a[1] as string[]) ?? [])
      case 'script:stop':        return this.cmdEngine.stop(a[0] as number | undefined)

      // file/folder pickers — no native dialog on a headless server / mobile client
      case 'dialog:choose-folder':
      case 'dialog:choose-file':
      case 'dialog:open-text-file':
        return null

      // game
      case 'game:get-status': return this.gameConn.getStatus()

      // action prompts (see action-prompt-watch.ts)
      case 'action-prompt:resolve':
        this.prompts.resolve(a[0] as string, a[1] as 'sent' | 'dismissed' | 'not-a-prompt')
        return
      // Discord is offered only to operators, and only once a webhook is set.
      case 'action-prompt:caps': return { discord: this.isAdmin() && discordConfigured() }
      // Settings → "Send a test": a made-up prompt after a delay (time to lock the
      // phone; a visible window swallows the push). Reports what it found.
      case 'action-prompt:test': {
        const delay = Math.min(Math.max(Number(a[0]) || 0, 0), 60_000)
        const all = s.getAll() as unknown as { push?: PushConfig & { actionPrompt?: boolean }; actionPrompts?: { discord?: boolean } }
        if (this.testTimer) clearTimeout(this.testTimer)
        this.testTimer = setTimeout(() => { this.testTimer = null; this.prompts.test() }, delay)
        return {
          pushReady: isPushReady(),
          devices:   subscriptionCount(this.user.userId),
          pushOn:    !!all.push?.enabled && all.push.actionPrompt !== false,
          discord:   !!all.actionPrompts?.discord && this.isAdmin() && discordConfigured(),
        }
      }
      // The character this session is ACTUALLY connected as — the authoritative
      // identity a resuming web client must trust over its own saved settings (a
      // reload can't be told which of several characters this conn is running, and
      // account-shared settings drift across devices). Empty until the name is known.
      case 'game:get-char':   return this.charName
      case 'game:disconnect': return this.endSession()
      case 'game:send': {
        this.prompts.command(a[0] as string)
        this.mission.command()
        this.gameConn.send(a[0] as string)
        this.emit('game:sent', a[0] as string)
        return
      }

      // broadcast bus (multi-boxing / link) — per user, not server-wide
      case 'broadcast:send':        return this.user.broadcast.send(a[0] as string)
      case 'broadcast:set-receive': return this.user.broadcast.setReceive(a[0] as boolean)

      // ── Magiloom messaging (character-to-character; separate from in-game speech) ──
      // The actor is ALWAYS the authenticated character name (this.charName) — never
      // taken from args — so a client can only ever act as the character it logged in
      // to SGE as. Rejected until a character is connected.
      case 'contacts:list':
      case 'contacts:add':
      case 'contacts:accept':
      case 'contacts:deny':
      case 'contacts:remove':
      case 'msg:history':
      case 'msg:mark-read':
      case 'msg:send': {
        const self = this.charName
        if (!self) throw new Error('Not connected as a character.')
        const hub = this.server.hub
        switch (channel) {
          case 'contacts:list':   return hub.contacts(self)
          case 'contacts:add':    return hub.requestContact(self, a[0] as string)
          case 'contacts:accept': return hub.acceptContact(self, a[0] as string)
          case 'contacts:deny':   return hub.denyContact(self, a[0] as string)
          case 'contacts:remove': return hub.removeContact(self, a[0] as string)
          case 'msg:history':     return hub.history(self, a[0] as string)
          case 'msg:mark-read':   return hub.markRead(self, a[0] as string)
          case 'msg:send':        return hub.send(self, a[0] as string, a[1] as string)
        }
        return
      }

      // automapper (shared world map). This DB is server-global — every user reads
      // and writes the same zones — so writes are gated to a connected DR character:
      // a drive-by account (email sign-up, no game login) can't corrupt the community
      // map, but real players exploring still contribute normally. Reads stay open
      // (it's just world geography).
      //
      // DESTRUCTIVE operations are operator-only (filesystem), because nothing here
      // records who contributed what: a zone file is the accumulated work of everyone
      // who has walked that area, so there is no such thing as deleting "your own"
      // zone. One client clearing a zone would erase geography for every other
      // player, which is what map:delete-zone used to do. Both it and map:clear are
      // refused remotely; a zone can still be corrected room-by-room via save-zone.
      // Account inventory. Belongs to the signed-in Magiloom account (this.user), so
      // any character of that account reads what any other filed. The game account
      // and character are taken from the client: they only decide where WITHIN this
      // user's own file a report sits, so a wrong value can mislabel the user's own
      // data and nothing else. Contents are bounded and cleaned in the store.
      // Daily rewards (rewards-cron.ts): this user's schedule and last run. The user
      // is the session's own; nothing here can reach another user's settings.
      case 'rewards:get': return getRewards(this.user.userId)
      case 'rewards:set': return setRewards(this.user.userId, (a[0] ?? {}) as Partial<RewardsConfig>)
      case 'rewards:run': return runRewardsNow(this.user.userId)

      case 'holdings:get':    return this.user.holdings.get()
      case 'holdings:put':    return this.user.holdings.put(a[0] as HoldingsPut)
      case 'holdings:remove': return this.user.holdings.remove(String(a[0] ?? ''), a[1] == null ? undefined : String(a[1]))

      case 'map:load':        return this.server.map.loadAll()
      case 'map:save-zone':
        if (!this.charName) throw new Error('Connect a character before editing the map.')
        return this.server.map.saveZone(a[0] as StoredZone)
      case 'map:delete-zone':
        throw new Error('The shared map is community-built; clearing a zone is operator-only.')
      case 'map:clear':       return   // disabled remotely — shared DB, operator-only
      case 'map:export':      return { ok: false, error: 'Export happens client-side on the web build.' }

      default:
        throw new Error(`Unknown channel: ${channel}`)
    }
  }

  // ── SGE auth flow (mirrors the three auth ipc handlers) ──────────────────────
  private async login(account: string, password: string): Promise<unknown> {
    // A generator left open by a client that reloaded mid-creation has no screen
    // attached to it any more; a fresh sign-in is where that gets cleaned up.
    this.charGen.disconnect()
    const result = await sgeAuth(account, password, (l) => this.lichLog('[sge] ' + l))
    if (!result.ok) return result
    this.pendingSelectInstance = result.selectInstance
    this.loginPassword = password   // consumed by headless Lich in selectCharacter
    this.user.settings.saveAccount(account)
    return { ok: true, instances: result.instances }
  }

  private async selectInstance(code: string): Promise<unknown> {
    if (!this.pendingSelectInstance) return { ok: false, error: 'Session expired.' }
    const result = await (this.pendingSelectInstance as (c: string) => Promise<{
      ok: boolean; error?: string; characters?: unknown[]
      selectCharacter?: (id: string) => Promise<SGELaunchKey>
      close?: () => void
    }>)(code)
    if (!result.ok) return result
    this.pendingSelectCharacter = result.selectCharacter ?? null
    this.pendingSelectClose     = result.close ?? null
    return { ok: true, characters: result.characters }
  }

  private async selectCharacter(
    characterId: string, characterName: string, accountName: string, useLich?: boolean,
  ): Promise<unknown> {
    const fetchKey = this.pendingSelectCharacter
    if (!fetchKey) return { ok: false, error: 'Session expired.' }
    this.pendingSelectCharacter = null
    // Fully end the PREVIOUS session first — this path also runs for an in-app
    // character switch, where the old socket and old Lich are still live. Frees the
    // old Lich's pooled port before we acquire a new one below.
    this.endSession()
    // What the last character saw is not this one's to replay to the next client.
    this.recentOutput.length = 0
    this.stickyRoomName = this.stickyRoomDesc = this.stickyRoomNav = null
    // From here we're holding a game session, so the metrics endpoints should show it
    // (as "(logging in…)" until the character name is parsed). Cleared by endSession.
    this.gameSessionActive = true
    this.user.settings.saveAccount(accountName, characterName)
    this.lichReadyDetected = false
    this.charName = characterName
    // Direct (non-Lich) connections never hit the <app char=…> branch in
    // wireEvents, so resolve this character's logging flag here; for Lich
    // sessions the same call runs again once Lich reports the character.
    this.applyLogging(characterName)

    // The "Connect with Lich" login toggle decides this per session; when omitted
    // (older client) fall back to the prior opt-in (the lichPath setting). The
    // engine itself comes from the shared install via the provisioner.
    const wantsLich = useLich ?? !!this.user.settings.get('lichPath')
    this.user.settings.patch({ connectWithLich: wantsLich } as never)
    const home = wantsLich ? provisionLichHome(this.server.dataDir, this.user.userId) : null
    const frostbite = process.env['MAGILOOM_LICH_FROSTBITE'] === '1'

    // ── Headless/broker mode (default): Lich owns the login ─────────────────────
    // Decided BEFORE any launch-key request, because in this mode we must not make
    // one. Lich authenticates itself from entry.yaml — its own full SGE handshake,
    // its own `L` request. A character has ONE live launch key, so also asking here
    // (and discarding it, as we used to) puts two claims on the same character
    // seconds apart and the game server refuses one of them with "Invalid login
    // key. Please relogin to the web site." Hand the login to Lich and drop our SGE
    // socket instead. Each session gets a unique detachable port, so any number of
    // characters can run Lich at once.
    if (home && !frostbite && this.loginPassword) {
      this.pendingSelectClose?.()
      this.pendingSelectClose = null
      writeLichEntry(home.home, accountName, this.loginPassword, characterName)
      this.loginPassword = null
      this.lichPort = this.server.ports.acquire()
      this.lichLog(`[sge] Launching Lich (headless mode, port ${this.lichPort}) for ${characterName}...`)
      this.lichMgr.spawnHeadless(characterName, this.lichPort, home.lichRbw, this.lichDirs(home))
      this.lichLog(`[sge] Attaching to Lich detachable client on port ${this.lichPort}...`)
      this.gameConn.connect('127.0.0.1', this.lichPort)
      return { ok: true }
    }

    // ── Every other path brokers the game connection itself, so it needs a key ──
    let key: SGELaunchKey
    try {
      key = await fetchKey(characterId)
    } catch (e) {
      this.gameSessionActive = false
      this.charName = ''
      return { ok: false, error: String(e) }
    }
    this.pendingSelectClose = null   // the L request consumed the SGE socket

    if (home && frostbite) {
      // Legacy single-instance path: Lich's frostbite `-g` listener is hardwired
      // to 127.0.0.1:11024, so only ONE can run per container. Gate to that slot
      // and connect any extra session directly. Kept as a fallback in case the
      // headless path misbehaves against a given Lich build.
      const port = this.server.ports.acquirePrimary()
      if (port === null) {
        this.lichLog('[sge] Another Lich session is already active on this server — connecting this character directly.')
        this.emit('lich:status', 'stopped')
        this.gameConn.connectDirect(key.host, key.port, key.key)
        return { ok: true, lich: false, lichBusy: true }
      }
      this.lichPort = port
      this.lichLog(`[sge] Launching Lich (frostbite mode, port ${this.lichPort}) for ${characterName}...`)
      this.lichMgr.spawnOnly(key.host, key.port, home.lichRbw, this.lichPort, this.lichDirs(home))
      this.lichLog(`[sge] Connecting to Lich on port ${this.lichPort}...`)
      this.gameConn.connectWithKey('127.0.0.1', this.lichPort, key.key)
      return { ok: true }
    }

    if (home) {
      // Headless Lich self-logs-in from entry.yaml, which needs the password we
      // only hold during the login flow. Missing (e.g. a resumed session) → direct.
      this.lichLog('[sge] No password available for headless Lich; connecting directly.')
      this.emit('lich:status', 'stopped')
      this.gameConn.connectDirect(key.host, key.port, key.key)
      return { ok: true, lich: false }
    }

    if (wantsLich) {
      this.lichLog('[sge] Lich requested but no shared install found — connecting directly.')
    }
    this.lichLog('[sge] Connecting directly to ' + key.host + ':' + key.port)
    this.gameConn.connectDirect(key.host, key.port, key.key)
    return { ok: true }
  }

  // ── Character creation ───────────────────────────────────────────────────────
  // Launching slot "0" opens DragonRealms' character generator as its own game
  // session (see lib/chargen.ts). It runs on the SGE session the login already
  // established, so it must be started from the character list — the same place
  // `L` would be sent for a real character. It never touches gameConn or Lich, so
  // it is not a "game session" for presence, metrics, or the gateway's keepalive.
  private async startCharGen(): Promise<unknown> {
    const fetchKey = this.pendingSelectCharacter
    if (!fetchKey) return { ok: false, error: 'Session expired — sign in again.' }
    let key: SGELaunchKey
    try {
      key = await fetchKey('0')
    } catch (e) {
      const msg = String(e)
      // The generator refuses accounts without an active subscription or trial.
      return { ok: false, error: /PROBLEM/i.test(msg)
        ? 'This account cannot create a character on this instance — an active subscription or trial is required.'
        : msg }
    }
    // Consumed: the eaccess socket closes with the launch response either way.
    this.pendingSelectCharacter = null
    this.pendingSelectClose     = null
    this.loginPassword          = null
    this.charGen.connect(key.host, key.port, key.key)
    return { ok: true }
  }

  /**
   * Launch dirs for this user's Lich, sandboxed when the server can (lich-sandbox.ts):
   * hand the home to the account's own uid and give Lich an allowlisted env. Called
   * right before every launch, so files written since the last one are handed over too.
   * If the handover itself fails, launch the old way rather than leave them without Lich.
   */
  private lichDirs(home: { home: string; lib: string; scripts: string }): LichDirs {
    const dirs: LichDirs = { home: home.home, lib: home.lib, scripts: home.scripts, label: this.user.userId }
    if (!sandboxDecision().enabled) return dirs
    try {
      const uid = lichUidFor(this.server.dataDir, this.user.userId)
      handOverLichHome(this.server.dataDir, home.home, uid)
      dirs.runAs = { uid, gid: uid, env: lichEnv(home.home) }
    } catch (e) {
      this.lichLog(`[lich] Sandbox setup failed, launching unsandboxed: ${String(e)}`)
      console.error(`[sandbox] handover failed for ${this.user.userId}:`, e)
      reportSecurityProblem(`Lich sandbox handover failed for ${this.user.userId}; it ran unsandboxed: ${String(e).slice(0, 200)}`)
    }
    return dirs
  }

  /** Ensure this user's writable Lich dirs exist and return their scripts dir. */
  private userScriptsDir(): string {
    return ensureUserScriptsDir(this.server.dataDir, this.user.userId)
  }

  /** This user's Lich home — the root the log channels are jailed to. Derived from
   *  the user id (never from request arguments), so no call can reach another's. */
  private lichHomeDir(): string {
    return userLichHome(this.server.dataDir, this.user.userId)
  }

  /** The signed-in Magiloom account id, or throw — sync tokens are minted per account. */
  private requireAccountId(): string {
    const id = /^acct-(.+)$/.exec(this.user.userId)?.[1]
    if (!id || !this.server.accounts) throw new Error('Sign in to a L4NT3RN account to use GitHub sync.')
    return id
  }

  /** `available` is false for device-bucket (signed-out) sessions: there is no
   *  account to mint a token against, so the UI hides the feature. */
  private profileSyncStatus(): ProfileSyncStatus & { available: boolean } {
    const available = /^acct-/.test(this.user.userId) && !!this.server.accounts
    return { available, ...this.user.profileSync.status() }
  }

  /** While GitHub sync is on, the repo owns its files: refuse edits/deletes of them
   *  here so the next push can't silently overwrite (or resurrect) the change. */
  private assertNotSynced(rel: string): void {
    if (this.user.profileSync.isManaged(rel)) {
      const name = rel.replace(/^(profiles|custom)[\\/]/, '')
      throw new Error(`${name} is synced from GitHub — edit it in your repo, or turn GitHub sync off in Settings → Lich.`)
    }
  }

  /** Is the signed-in Magiloom account on the MAGILOOM_ADMIN_EMAILS allowlist? */
  private isAdmin(): boolean {
    const id = /^acct-(.+)$/.exec(this.user.userId)?.[1]
    return !!(id && this.server.accounts?.getAccount(id)?.admin)
  }

  /** This account's storage plan, resolved the same way the pruner resolves it —
   *  including downgrade grace — so what the client shows matches what will
   *  actually be deleted. */
  private tierInfo(): TierInfo {
    const id = /^acct-(.+)$/.exec(this.user.userId)?.[1]
    const account = id && this.server.accounts ? this.server.accounts.getAccount(id) : null
    const state: TierState = account
      ? { tier: account.tier, prevTier: account.prevTier, tierChangedAt: account.tierChangedAt }
      : { tier: 'free' }
    const limits = effectiveLimits(state)
    return {
      tier: state.tier,
      maxDays: limits.maxDays,
      maxBytes: limits.maxBytes,
      choices: limits.choices,
      effectiveDays: resolveRetentionDays(
        state, this.user.settings.get('lichLogRetentionDays')),
      graceMs: graceRemainingMs(state),
      ...(state.prevTier ? { prevTier: state.prevTier } : {}),
    }
  }

  /** True when `name` is the character this session is currently connected as
   *  (case-insensitive). Guards avatar writes: you can only set the avatar of the
   *  character you're logged in to DR as, so a name you don't play can't be claimed. */
  private isSelf(name: string): boolean {
    const self = this.charName.trim().toLowerCase()
    return !!self && (name ?? '').trim().toLowerCase() === self
  }

  /**
   * Stop Lich and return its port to the pool — but only ONCE THE PROCESS IS GONE.
   * PortAllocator.acquire() hands back the lowest free port, so releasing while the
   * Ruby process is still dying gives the next session a port the old Lich still
   * binds, and that Lich dies on startup. Detaching the port from the session up
   * front means a reconnect just takes the next free one instead of waiting.
   */
  private stopLich(): void {
    const port = this.lichPort
    this.lichPort = null
    this.lichConn.disconnect()
    void this.lichMgr.stopAndWait().then(() => {
      if (port !== null) this.server.ports.release(port)
    })
  }

  /**
   * End the game session and release everything it holds: running scripts, the game
   * socket, Lich, Lich's POOLED PORT, and this character's messaging presence.
   *
   * Dropping only the socket is not a disconnect — headless Lich is the process that
   * authenticated to DR and owns the detachable-client port, so leaving it up keeps
   * the character logged in and permanently burns a port out of the allocator pool.
   * Every way a session can end comes through here: an explicit `game:disconnect`,
   * any unsolicited drop from DR, the start of a new connect, and gateway dispose().
   *
   * The Session SHELL survives (its WebSocket clients stay attached and can log in
   * again); it just holds no resources. With the game socket down, the gateway's
   * keepalive no longer applies, so an abandoned shell falls to the short grace.
   *
   * Re-entrant-safe: gameConn.disconnect() re-emits 'disconnected', whose handler
   * calls straight back into this.
   */
  private ending = false
  private endSession(): void {
    if (this.ending) return
    this.ending = true
    try {
      // Captured up front: gameConn.disconnect() below reports its own drop, and we
      // want exactly one 'game:disconnected' — and none at all for a session that
      // held nothing (endSession also runs at the START of a connect).
      const wasLive = this.isGameConnected() || this.lichPort !== null
      this.gameSessionActive = false
      this.cmdEngine.stop()
      this.gameConn.disconnect()
      this.stopLich()
      this.lichReadyDetected = false
      this.missionEnded()
      this.charName = ''
      this.syncPresence()   // game socket down → deregister from the messaging hub
      if (wasLive) this.emit('game:disconnected')
    } finally {
      this.ending = false
    }
  }

  /** Tear down per-session resources (mirrors window-all-closed for one window).
   *  Called by the gateway once the last client is gone and grace/keepalive expires. */
  private testTimer: ReturnType<typeof setTimeout> | null = null

  dispose(): void {
    if (this.testTimer) { clearTimeout(this.testTimer); this.testTimer = null }
    this.user.holdings.off('changed', this.onHoldingsChanged)
    this.user.profileSync.off('changed', this.onProfileSyncChanged)
    this.loginPassword = null
    this.charGen.disconnect()
    this.endSession()
  }
}
