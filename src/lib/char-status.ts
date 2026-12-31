import { GameLineReader } from './game-lines'
import { StreamEventExtractor } from './stream-events'
import { parseScriptLine, type ScriptEvent } from './script-status'

// ── One character's status, for mission control ─────────────────────────────────
// Fed the session's raw game stream; keeps what a mission-control card shows: which
// scripts run and what they're doing, room, vitals, roundtime, the skills moving,
// the last few lines, and a short list of events worth the player's eyes.
//
// Pure apart from the clock, which every entry point takes as `now`, so tests can
// drive it without timers. One instance per game session.

export type Mode = 'scripted' | 'hand' | 'idle'
export type EventLevel = 'info' | 'warn' | 'urgent'

export interface RunningScript { name: string; paused: boolean; since: number; background: boolean }
export interface CharEvent { at: number; level: EventLevel; kind: string; text: string }
/** `gained`: ranks learned since this session first saw the skill, e.g. 0.37. */
export interface SkillMove { name: string; rank: number; mind: number; gained: number }

export interface CharStatus {
  name:      string
  connected: boolean
  mode:      Mode
  scripts:   RunningScript[]
  /** What the character is doing, in words, and since when. */
  activity:  { text: string; detail: string; since: number } | null
  t2:        { name: string; start: number | null; since: number } | null
  hunt:      { zone: string; minutes: number; left: number | null; since: number } | null
  room:      { name: string; id: number | null } | null
  vitals:    Partial<Record<'health' | 'mana' | 'stamina' | 'spirit' | 'concentration', number>>
  hidden:    boolean
  invisible: boolean
  dead:      boolean
  posture:   string | null
  /** Local epoch ms when roundtime / cast time end, or null. */
  rtUntil:   number | null
  castUntil: number | null
  skills:    SkillMove[]
  lines:     string[]
  events:    CharEvent[]
  updatedAt: number
}

/** Scripts that run all session long as helpers; they don't make a character "scripted". */
export const BACKGROUND_SCRIPTS = new Set([
  'afk', 'afk2', 'alias', 'almanac', 'almanac2', 'autostart', 'dependency', 'drinfomon',
  'exp-monitor', 'infomon', 'jail-buddy', 'lnet', 'log', 'logxml', 'moonwatch', 'repository',
  'roomnumbers', 'sanowret-crystal', 'spellmonitor', 'start', 'textsubs', 'timeout',
])

// Words for the script doing the work. Anything else reads "Running <name>".
const FRIENDLY: Record<string, string> = {
  'go2': 'Walking', 'bescort': 'Travelling', 'hunting-buddy': 'Hunting', 'combat-trainer': 'Fighting',
  'burgle': 'Burgling', 'steal': 'Stealing', 'safe-room': 'Getting healed', 'sell-loot': 'Selling loot',
  'shopkeepr': 'Shopping', 'restock': 'Restocking', 'crossing-repair': 'Repairing gear',
  'self-repair': 'Repairing gear', 'workorders': 'Doing work orders', 'forge': 'Forging',
  'athletics': 'Training Athletics', 'outdoorsmanship': 'Training Outdoorsmanship',
  'outdoorsmanship3': 'Training Outdoorsmanship', 'performance': 'Performing', 'buff': 'Buffing',
  'checkfavors': 'Checking favors', 'journal': 'Writing in a journal', 'astrology': 'Studying the sky',
  'attunement': 'Training Attunement', 'magic-training': 'Training magic', 'theurgy': 'Training Theurgy',
  'mech-lore': 'Training Mechanical Lore', 'first-aid': 'Training First Aid', 'pick': 'Picking boxes',
  't2': 'Training',
}

/** A character that was scripted and has run nothing for this long gets an alert. */
export const IDLE_AFTER_MS = 10 * 60_000
/** A player command this recent means someone is playing by hand. */
const HAND_WINDOW_MS = 10 * 60_000
const MAX_LINES = 5
const MAX_EVENTS = 20
const MIND_LOCK = 34
/** A skill's lock is announced again only after it drains below this. */
const LOCK_REARM = 30

const VITAL_IDS = new Set(['health', 'mana', 'stamina', 'spirit', 'concentration'])
const POSTURES: Record<string, string> = {
  IconSTANDING: 'Standing', IconSITTING: 'Sitting', IconKNEELING: 'Kneeling', IconPRONE: 'Lying down',
}
const ATTR = (tag: string, name: string): string | null => {
  const m = new RegExp(`\\b${name}\\s*=\\s*(['"])(.*?)\\1`).exec(tag)
  return m ? m[2]! : null
}

// Progress is rank + percent/100. Mindstate is NOT progress: the pool drains as it
// turns into ranks (Arcana [26/34] → [ 5/34] on a rank-up), so a skill learning
// fast can show a falling mindstate.
interface SkillTrack { rank: number; mind: number; progress: number; first: number; changedAt: number; lockShown: boolean }

export class CharStatusTracker {
  // Every stream: DR leaves a stream open until the next prompt, and a script line
  // Lich injects in the meantime must still count. Only main text becomes a card line.
  private reader = new GameLineReader({ mono: true, otherStreams: true })
  private extractor = new StreamEventExtractor()
  private pendingTag = ''
  private s: CharStatus
  private skillTrack = new Map<string, SkillTrack>()
  private serverClock: { server: number; local: number } | null = null
  private lastCommandAt: number | null = null
  // When the character last ran a working (non-background) script; null if never.
  private workedAt: number | null = null
  private idleAlerted = false
  private lastStatus: { script: string | null; text: string; at: number } | null = null

  constructor(now = Date.now()) {
    this.s = CharStatusTracker.blank(now)
  }

  private static blank(now: number): CharStatus {
    return {
      name: '', connected: false, mode: 'idle', scripts: [], activity: null, t2: null, hunt: null,
      room: null, vitals: {}, hidden: false, invisible: false, dead: false, posture: null,
      rtUntil: null, castUntil: null, skills: [], lines: [], events: [], updatedAt: now,
    }
  }

  /** The game connection came up: forget the last session's state. */
  connected(now = Date.now()): void {
    const name = this.s.name
    this.s = CharStatusTracker.blank(now)
    this.s.name = name
    this.s.connected = true
    this.reader = new GameLineReader({ mono: true, otherStreams: true })
    this.extractor.reset()
    this.pendingTag = ''
    this.skillTrack.clear()
    this.serverClock = null
    this.lastCommandAt = null
    this.workedAt = null
    this.idleAlerted = false
    this.lastStatus = null
  }

  disconnected(now = Date.now()): CharEvent {
    this.s.connected = false
    this.s.scripts = []
    return this.event(now, 'warn', 'disconnect', 'Disconnected from the game.')
  }

  setName(name: string): void { this.s.name = name }

  /** A player (not a script) sent a command from one of the attached clients. */
  command(now = Date.now()): void { this.lastCommandAt = now }

  /** Feed one raw chunk. Returns the warn/urgent events it raised (for alerts). */
  feed(raw: string, now = Date.now()): CharEvent[] {
    const raised: CharEvent[] = []
    this.readTags(raw, now, raised)
    for (const ev of this.extractor.feed(raw, now)) {
      if (ev.e === 'room') this.s.room = { name: ev.name, id: this.s.room?.id ?? null }
      else if (ev.e === 'exp' && ev.pool) this.skill(ev.skill, ev.rank, ev.pct, ev.pool, now)
    }
    for (const line of this.reader.feed(raw)) {
      if (line.separator) continue
      const ev = parseScriptLine(line.text)
      if (ev) { this.script(ev, now, raised); continue }
      if (line.stream) continue                                // not main-window text
      if (/^\s*\[[\w/.-]+\]>/.test(line.text)) continue   // a script's command echo
      this.s.lines.push(line.text.trim())
      if (this.s.lines.length > MAX_LINES) this.s.lines.shift()
    }
    this.s.updatedAt = now
    return raised
  }

  /** Time passing with no input: the idle alert. Returns it once when it fires. */
  tick(now = Date.now()): CharEvent | null {
    if (!this.s.connected || this.idleAlerted || this.workedAt === null) return null
    if (this.working().length) return null
    const quietSince = Math.max(this.workedAt, this.lastCommandAt ?? 0)
    if (now - quietSince < IDLE_AFTER_MS) return null
    this.idleAlerted = true
    return this.event(now, 'warn', 'idle', `No script has run for ${Math.round(IDLE_AFTER_MS / 60_000)} minutes.`)
  }

  /** The card's view of this character, derived fresh. */
  snapshot(now = Date.now()): CharStatus {
    const working = this.working()
    const mode: Mode = working.length ? 'scripted'
      : this.lastCommandAt !== null && now - this.lastCommandAt < HAND_WINDOW_MS ? 'hand' : 'idle'
    return {
      ...this.s,
      mode,
      scripts: this.s.scripts.map(x => ({ ...x })),
      activity: this.activity(working, now),
      rtUntil: this.s.rtUntil !== null && this.s.rtUntil > now ? this.s.rtUntil : null,
      castUntil: this.s.castUntil !== null && this.s.castUntil > now ? this.s.castUntil : null,
      skills: this.topSkills(),
      lines: [...this.s.lines],
      events: [...this.s.events],
      vitals: { ...this.s.vitals },
    }
  }

  // ── internals ───────────────────────────────────────────────────────────────

  private working(): RunningScript[] { return this.s.scripts.filter(x => !x.background) }

  private activity(working: RunningScript[], now: number): CharStatus['activity'] {
    const leaf = working[working.length - 1]
    if (!leaf) return null
    const text = FRIENDLY[leaf.name] ?? `Running ${leaf.name}`
    const details: string[] = []
    const t2 = this.s.t2
    if (t2 && working.some(x => x.name === 't2')) details.push(`t2: ${t2.name}`)
    const hunt = this.s.hunt
    if (hunt && working.some(x => x.name === 'hunting-buddy' || x.name === 'combat-trainer')) {
      details.push(hunt.left !== null ? `${hunt.zone} · ${hunt.left} min left` : `${hunt.zone} · ${hunt.minutes} min`)
    }
    if (!details.length && this.lastStatus && this.lastStatus.at >= leaf.since) details.push(this.lastStatus.text)
    if (leaf.paused) details.unshift('paused')
    return { text, detail: details.join(' · '), since: leaf.since }
  }

  private topSkills(): SkillMove[] {
    return [...this.skillTrack.entries()]
      .filter(([, t]) => t.progress > t.first)
      .sort((a, b) => (b[1].progress - b[1].first) - (a[1].progress - a[1].first) || b[1].changedAt - a[1].changedAt)
      .slice(0, 3)
      .map(([name, t]) => ({ name, rank: t.rank, mind: t.mind, gained: Math.round((t.progress - t.first) * 100) / 100 }))
  }

  private event(now: number, level: EventLevel, kind: string, text: string): CharEvent {
    const ev = { at: now, level, kind, text }
    this.s.events.push(ev)
    if (this.s.events.length > MAX_EVENTS) this.s.events.shift()
    return ev
  }

  private raise(raised: CharEvent[], now: number, level: EventLevel, kind: string, text: string): void {
    const ev = this.event(now, level, kind, text)
    if (level !== 'info') raised.push(ev)
  }

  private skill(name: string, rank: number, pct: number, pool: string, now: number): void {
    const mind = Number(pool.split('/')[0])
    if (!Number.isFinite(mind)) return
    const progress = rank + pct / 100
    const t = this.skillTrack.get(name)
    if (!t) { this.skillTrack.set(name, { rank, mind, progress, first: progress, changedAt: now, lockShown: mind >= MIND_LOCK }); return }
    if (t.mind !== mind || t.progress !== progress) {
      // A locked skill hovers at 33–34 as it drains; say so once until it really drains.
      if (mind >= MIND_LOCK && !t.lockShown) { t.lockShown = true; this.event(now, 'info', 'locked', `${name} locked.`) }
      else if (mind < LOCK_REARM) t.lockShown = false
      if (progress > t.progress) t.changedAt = now
      t.mind = mind; t.rank = rank; t.progress = progress
    }
  }

  private script(ev: ScriptEvent, now: number, raised: CharEvent[]): void {
    const list = this.s.scripts
    switch (ev.kind) {
      case 'started':
        if (!list.some(x => x.name === ev.script)) list.push({ name: ev.script, paused: false, since: now, background: BACKGROUND_SCRIPTS.has(ev.script) })
        break
      case 'exited': {
        const i = list.findIndex(x => x.name === ev.script)
        if (i !== -1) list.splice(i, 1)
        if (ev.script === 't2') this.s.t2 = null
        if (ev.script === 'hunting-buddy') this.s.hunt = null
        break
      }
      case 'paused':
      case 'unpaused': {
        const x = list.find(y => y.name === ev.script)
        if (x) x.paused = ev.kind === 'paused'
        break
      }
      case 'list': {
        // ;list is the truth: keep start times for scripts we already knew about.
        const known = new Map(list.map(x => [x.name, x]))
        this.s.scripts = ev.scripts.map(x => ({
          name: x.name, paused: x.paused, since: known.get(x.name)?.since ?? now, background: BACKGROUND_SCRIPTS.has(x.name),
        }))
        break
      }
      case 't2-step':
        this.s.t2 = { name: ev.name, start: ev.start, since: now }
        this.event(now, 'info', 't2-step', `Started ${ev.name}.`)
        break
      case 't2-done':
        this.event(now, 'info', 't2-done', `Finished ${ev.name} in ${ev.took}.`)
        break
      case 't2-idle':
        this.raise(raised, now, 'warn', 't2-idle', 't2 ran out of things to do.')
        break
      case 'hunt-start':
        this.s.hunt = { zone: ev.zone, minutes: ev.minutes, left: null, since: now }
        break
      case 'hunt-left':
        if (this.s.hunt) this.s.hunt.left = ev.minutes
        break
      case 'hunt-stop':
        this.raise(raised, now, ev.urgent ? 'urgent' : 'info', 'hunt-stop', `Hunt stopped: ${ev.reason}.`)
        break
      case 'error':
        this.raise(raised, now, 'warn', 'error', ev.script ? `${ev.script}: ${ev.text}` : ev.text)
        break
      case 'status':
        this.lastStatus = { script: ev.script, text: ev.text, at: now }
        break
    }
    if (this.working().length) { this.workedAt = now; this.idleAlerted = false }
  }

  private readTags(raw: string, now: number, raised: CharEvent[]): void {
    let s = this.pendingTag + raw
    this.pendingTag = ''
    const cut = s.lastIndexOf('<')
    if (cut !== -1 && s.indexOf('>', cut) === -1 && s.length - cut < 2048) { this.pendingTag = s.slice(cut); s = s.slice(0, cut) }
    const re = /<(progressBar|indicator|roundTime|castTime|prompt|nav)\b[^>]*>/gi
    let m: RegExpExecArray | null
    while ((m = re.exec(s)) !== null) {
      const tag = m[0]
      switch (m[1]!.toLowerCase()) {
        case 'progressbar': {
          const id = ATTR(tag, 'id'), v = Number(ATTR(tag, 'value'))
          if (id && VITAL_IDS.has(id) && Number.isFinite(v)) (this.s.vitals as Record<string, number>)[id] = v
          break
        }
        case 'indicator': {
          const id = ATTR(tag, 'id') ?? '', on = ATTR(tag, 'visible') === 'y'
          if (id === 'IconHIDDEN') this.s.hidden = on
          else if (id === 'IconINVISIBLE') this.s.invisible = on
          else if (id === 'IconDEAD') {
            if (on && !this.s.dead) this.raise(raised, now, 'urgent', 'death', 'Died.')
            this.s.dead = on
          } else if (POSTURES[id] && on) this.s.posture = POSTURES[id]!
          break
        }
        case 'prompt': {
          const t = Number(ATTR(tag, 'time'))
          if (Number.isFinite(t) && t > 0) this.serverClock = { server: t, local: now }
          break
        }
        case 'roundtime':
        case 'casttime': {
          const v = Number(ATTR(tag, 'value'))
          if (!Number.isFinite(v) || v <= 0) break
          // Server epoch seconds → local ms, through the last prompt's clock.
          const server = this.serverClock ?? { server: Math.floor(now / 1000), local: now }
          const until = server.local + (v - server.server) * 1000
          if (m[1]!.toLowerCase() === 'roundtime') this.s.rtUntil = until
          else this.s.castUntil = until
          break
        }
        case 'nav': {
          const id = Number(ATTR(tag, 'rm'))
          if (Number.isFinite(id) && id > 0) this.s.room = { name: this.s.room?.name ?? '', id }
          break
        }
      }
    }
  }
}
