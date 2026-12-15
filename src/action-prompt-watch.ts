import { GameLineReader } from './lib/game-lines'
import { PromptTracker, isUrgent, type PromptEvent } from './lib/action-prompt'

// ── Action prompts, server side ──────────────────────────────────────────────────
// The web app's detector for game lines that ask the character to type or say
// something specific. It runs here rather than in the page because a closed page
// runs nothing: the session lives on, so the server can still see the prompt and
// reach the player's phone. Attached clients get each prompt as an event and show
// the same window the desktop app builds for itself; nothing is ever sent from
// here. The reply only goes out when the player presses Send.
//
// A response to a command isn't a prompt. The game answers a command in one block
// (response, then its prompt marker), so any command this session sends, or a Lich
// script's "[name]>cmd" line, marks the current block as solicited until the next
// prompt marker.

export interface ShownPrompt extends PromptEvent {
  context: string[]   // the main-window lines just before it
  test?:   boolean    // made up by Settings → "Send a test"; its Send goes nowhere
}

const TEST_KEY = 'lantern-test-prompt'

export interface WatchHooks {
  /** Settings, read fresh for each candidate line. `self` is the character's name. */
  config(): { enabled: boolean; ignores: string[]; self?: string }
  /** Show (or update) the prompt in every attached client. */
  show(p: ShownPrompt): void
  /** Close it in every attached client: answered, or set aside, elsewhere. */
  clear(key: string): void
  /** Reach the player away from the app: push, Discord. */
  alert(p: ShownPrompt): void
  /** Is any client attached right now? */
  attached(): boolean
}

// After connecting, the login banner and news are full of instructions; for this
// long only an already-escalating prompt counts.
const LOGIN_QUIET_MS = 60_000
// A prompt is offered again to a client that attaches this long after its last sighting.
const PENDING_MS = 10 * 60_000
// One remote alert per prompt per this long, unless it reaches a new level.
const ALERT_EVERY_MS = 60_000
const CONTEXT_LINES = 6
// Lich and script command echoes, e.g. "[custom/pick2]>appraise my box".
const SCRIPT_ECHO_RE = /^\s*\[[\w/.-]+\]>/

export class ActionPromptWatch {
  private reader = new GameLineReader({ otherStreams: true })
  private tracker = new PromptTracker()
  private solicited = false
  private connectedAt = 0
  private context: string[] = []
  private pending: ShownPrompt | null = null
  private alerted = new Map<string, { at: number; level: number }>()

  constructor(private readonly hooks: WatchHooks) {}

  /** The game connection came up: start the login quiet window, forget old state. */
  connected(now = Date.now()): void {
    this.connectedAt = now
    this.reader = new GameLineReader({ otherStreams: true })
    this.tracker = new PromptTracker()
    this.solicited = false
    this.context = []
    this.pending = null
    this.alerted.clear()
  }

  /** A command went to the game from this session: its response isn't a prompt.
   *  Sending the pending prompt's reply (from any device, or typed) answers it. */
  command(cmd: string, now = Date.now()): void {
    this.solicited = true
    const p = this.pending
    if (p && p.command && cmd.trim().toLowerCase() === p.command.trim().toLowerCase()) this.resolve(p.key, 'sent', now)
  }

  /** A client answered or set aside the prompt. */
  resolve(key: string, outcome: 'sent' | 'dismissed' | 'not-a-prompt', now = Date.now()): void {
    if (outcome === 'sent') this.tracker.markSent(key, now)
    if (this.pending?.key === key) this.pending = null
    this.hooks.clear(key)
  }

  /** A made-up prompt through the real path: shown, alerted (whoever is attached),
   *  and offered again to a client that attaches, so tapping the push can be tried. */
  test(now = Date.now()): void {
    const p: ShownPrompt = {
      key: TEST_KEY, command: 'respond', test: true,
      text: 'This is a test from Lantern. A real prompt would appear here: "Type RESPOND to show you are here."',
      seen: 1, level: 1, firstAt: now, lastAt: now,
      overrode: false, escalating: false, stillRepeating: false, urgent: false, context: [],
    }
    this.pending = p
    this.hooks.show(p)
    this.hooks.alert(p)
  }

  /** The unanswered prompt a newly attached client should open with, if recent. */
  pendingPrompt(now = Date.now()): ShownPrompt | null {
    const p = this.pending
    return p && now - p.lastAt <= PENDING_MS ? p : null
  }

  feed(raw: string, now = Date.now()): void {
    for (const l of this.reader.feed(raw)) {
      if (l.separator) { this.solicited = false; continue }
      // Another window's text (thoughts, logons, …) only matters if it's a staff
      // SEND, which could come on any stream; it isn't main-window context.
      if (l.stream) { if (isUrgent(l.text)) this.line(l.text, now); continue }
      if (SCRIPT_ECHO_RE.test(l.text)) this.solicited = true
      this.line(l.text, now)
      this.context.push(l.text)
      if (this.context.length > CONTEXT_LINES) this.context.shift()
    }
  }

  private line(text: string, now: number): void {
    const cfg = this.hooks.config()
    if (!cfg.enabled) return
    this.tracker.setIgnores(cfg.ignores)
    this.tracker.setSelf(cfg.self ?? '')
    const quiet = now - this.connectedAt < LOGIN_QUIET_MS
    const ev = this.tracker.observe(text, now, quiet, this.solicited)
    if (!ev) return
    const p: ShownPrompt = { ...ev, context: this.context.slice() }
    this.pending = p
    this.hooks.show(p)

    // Away from the app, every prompt goes out; with the app open, only one that is
    // speeding up or urgent (the open window may be on a desk nobody is sitting at).
    if (this.hooks.attached() && !ev.escalating && !ev.urgent) return
    const last = this.alerted.get(ev.key)
    if (last && now - last.at < ALERT_EVERY_MS && ev.level <= last.level) return
    this.alerted.set(ev.key, { at: now, level: ev.level })
    this.hooks.alert(p)
  }
}
