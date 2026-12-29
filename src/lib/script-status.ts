// ── What Lich scripts say about themselves ───────────────────────────────────────
// Turns one main-window line into a script event, for mission control. Two sources:
//
//  • Lich core. Every script start and stop is announced:
//      --- Lich: t2 active.            --- Lich: custom/foo has exited.
//      --- Lich: t2 paused.            --- Lich: t2 unpaused.
//    and `;list` answers on one line: "--- Lich: a, b (paused)" / "no active scripts".
//
//  • dr-scripts' status lines. Most of the popular scripts (t2, hunting-buddy,
//    combat-trainer, burgle, safe-room, …) tag progress with "***STATUS***", in one of
//    two forms depending on whether they call `echo` or `DRC.message`:
//      [t2: ***STATUS*** Starting (35) ["Forging"]]      (echo: "[script: text]")
//      ***STATUS*** Beginning hunt '["d1"]' for '30' minutes   (DRC.message: bare, bold)
//
// Shapes are taken from real Lich logs (C:\Ruby4Lich5\Lich5\logs), not just the
// script source: t2 prints a training entry's title with Ruby's Array#to_s, so the
// name really does arrive as ["Forging"].

export interface ListedScript { name: string; paused: boolean }

export type ScriptEvent =
  | { kind: 'started' | 'exited' | 'paused' | 'unpaused'; script: string }
  | { kind: 'list'; scripts: ListedScript[] }
  /** t2 began a training_list entry. `start` is its `start:` value when printed. */
  | { kind: 't2-step'; name: string; start: number | null }
  | { kind: 't2-done'; name: string; took: string }
  /** t2 has nothing it can train right now. */
  | { kind: 't2-idle' }
  | { kind: 'hunt-start'; zone: string; minutes: number }
  | { kind: 'hunt-left'; minutes: number }
  /** A hunt ended or was skipped. `urgent` when the reason needs the player. */
  | { kind: 'hunt-stop'; reason: string; urgent: boolean }
  /** Any other status line, attributed to its script when the line says. */
  | { kind: 'status'; script: string | null; text: string }
  | { kind: 'error'; script: string | null; text: string }

// Script names as Lich prints them, optionally under custom/.
const NAME = '(?:custom\\/)?([A-Za-z0-9][\\w.-]*)'
const LIFECYCLE_RE = new RegExp(`^---\\s*Lich:\\s*${NAME}\\s+(active|has exited|paused|unpaused)\\.\\s*$`)
const LIST_RE = /^---\s*Lich:\s*(.+?)\s*$/
const LIST_NAME_RE = /^[A-Za-z0-9][\w./-]*$/
// "[t2: text]" — Lich's echo framing. The script name can carry custom/.
const ECHO_RE = /^\[(?:custom\/)?([A-Za-z0-9][\w.-]*):\s(.*)\]$/
const STATUS_TAG = '***STATUS***'

/** `["Forging"]` → `Forging`; `["a", "b"]` → `a, b`; anything else unchanged. */
export function unRubyArray(s: string): string {
  const t = s.trim()
  const m = /^\[(.*)\]$/.exec(t)
  if (!m) return t
  const parts = m[1]!.split(',').map(p => p.trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1'))
  return parts.filter(Boolean).join(', ') || t
}

// Hunt endings that mean the character is in trouble or waiting on the player.
// Everything else (time's up, enough boxes, skills locked) is routine.
const URGENT_STOP_RE = /bleeding|low health|manual intervention|too injured/i

function parseStatus(script: string | null, text: string): ScriptEvent {
  let m: RegExpExecArray | null
  if ((m = /^Starting \((\d+)\)\s+(.+)$/.exec(text))) return { kind: 't2-step', name: unRubyArray(m[2]!), start: Number(m[1]) }
  if ((m = /^Starting\s+(.+)$/.exec(text))) return { kind: 't2-step', name: unRubyArray(m[1]!), start: null }
  if ((m = /^Completed\s+(.+?)\s+in\s+([\dhms:]+)$/.exec(text))) return { kind: 't2-done', name: unRubyArray(m[1]!), took: m[2]! }
  if ((m = /^Beginning hunt '(.*)' for '(\d+)' minutes$/.exec(text))) return { kind: 'hunt-start', zone: unRubyArray(m[1]!), minutes: Number(m[2]) }
  if ((m = /^(\d+) minutes of hunting remaining$/.exec(text))) return { kind: 'hunt-left', minutes: Number(m[1]) }
  if ((m = /^(?:Stopping|Exiting|Skipping)\b.*?\bbecause\s+(.+)$/.exec(text))) {
    return { kind: 'hunt-stop', reason: m[1]!, urgent: URGENT_STOP_RE.test(m[1]!) }
  }
  if (/too injured to hunt/i.test(text)) return { kind: 'hunt-stop', reason: 'too injured to hunt', urgent: true }
  return { kind: 'status', script, text }
}

/** Parse one main-window line. Null for every line that isn't about scripts. */
export function parseScriptLine(raw: string): ScriptEvent | null {
  const line = raw.trim()
  if (!line) return null

  if (line.startsWith('---')) {
    const life = LIFECYCLE_RE.exec(line)
    if (life) {
      const k = life[2]!
      const kind = k === 'active' ? 'started' : k === 'has exited' ? 'exited' : (k as 'paused' | 'unpaused')
      return { kind, script: life[1]! }
    }
    const list = LIST_RE.exec(line)
    if (list) {
      const payload = list[1]!
      if (/^no active scripts\.?$/i.test(payload)) return { kind: 'list', scripts: [] }
      const scripts: ListedScript[] = []
      for (const part of payload.split(',')) {
        const p = part.trim()
        const paused = / \(paused\)$/.test(p)
        const name = (paused ? p.slice(0, -' (paused)'.length) : p).replace(/^custom\//, '')
        // Prose with a comma in it, not a list: give up on the whole line.
        if (!LIST_NAME_RE.test(name)) return null
        scripts.push({ name, paused })
      }
      return scripts.length ? { kind: 'list', scripts } : null
    }
    return null
  }

  let script: string | null = null
  let text = line
  const echo = ECHO_RE.exec(line)
  if (echo) { script = echo[1]!; text = echo[2]!.trim() }

  if (text.startsWith(STATUS_TAG)) return parseStatus(script, text.slice(STATUS_TAG.length).trim())
  if (/^Ran out of things to do\b/.test(text)) return { kind: 't2-idle' }
  if (/^ERROR(?: executing|:)\s/.test(text) || /^Failed to start script\b/.test(text)) return { kind: 'error', script, text }
  return null
}
