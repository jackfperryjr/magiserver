import { Socket } from 'net'
import type { HoldingItem } from './holdings-store'
import { StreamReader, type CapturedKind, type StreamEvent } from './holdings-capture'

// ── One character's daily login ─────────────────────────────────────────────────
// Logs a character in with a launch key, reads the daily login reward off the
// welcome text, optionally takes stock of what it owns, and QUITs.
//
// The stock-take is three commands, each waited out before the next:
//   LOOK IN MY PORTAL — an eddy's contents aren't part of INVENTORY LIST until the
//     portal has been looked into, so this comes first. On a character with no eddy
//     it is a "could not find" line and no roundtime.
//   INVENTORY LIST    — 3s roundtime.
//   VAULT STANDARD    — 5s roundtime; free for Premium, an urchin runner otherwise.
//
// Unlike the action this replaces, it QUITs instead of dropping the socket, so the
// character leaves the game rather than standing link-dead until it's reaped.

export interface LaunchKey { host: string; port: number; key: string }

export interface LoginOutcome {
  /** The reward text, or "already claimed" when none was announced. */
  reward:  string
  inv?:    HoldingItem[]
  vault?:  HoldingItem[]
  /** Things worth showing next to the result: a command that came to nothing, etc. */
  notes:   string[]
}

export interface LoginOptions {
  /** Run the stock-take after the reward. */
  inventory: boolean
  signal?:   AbortSignal
  log?:      (line: string) => void
  /** Test seam. */
  connect?:  (host: string, port: number) => Socket
}

// The two ways the game announces a login reward (from simu-rewards).
const REWARD_RES = [
  /You have earned the following reward: (.*)!/,
  /consecutive days, you have earned (.*?)(?:!|\.)/,
]
const WAIT_RE = /\.\.\.wait (\d+) seconds?\./i

/** The login reward a line announces, if it announces one. Exported for tests. */
export function rewardIn(text: string): string | null {
  if (!/You have earned the following reward:|consecutive days, you have earned/.test(text)) return null
  for (const re of REWARD_RES) {
    const m = re.exec(text)
    if (m) return m[1]!.trim()
  }
  return 'claimed login reward'
}

const sleep = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((resolve, reject) => {
  if (signal?.aborted) { reject(signal.reason instanceof Error ? signal.reason : new Error('aborted')); return }
  const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms)
  const onAbort = (): void => { clearTimeout(t); reject(signal!.reason instanceof Error ? signal!.reason : new Error('aborted')) }
  signal?.addEventListener('abort', onAbort, { once: true })
})

export async function loginCharacter(launch: LaunchKey, opts: LoginOptions): Promise<LoginOutcome> {
  const log = opts.log ?? (() => {})
  const sock = opts.connect ? opts.connect(launch.host, launch.port) : new Socket()
  sock.setEncoding('latin1')

  const reader = new StreamReader()
  const notes: string[] = []
  let reward: string | null = null
  let closed = false
  let failure: Error | null = null
  // Everything since the last command went out, for the waits below to look through.
  let since: StreamEvent[] = []
  let lastPrompt = 0        // server seconds
  let rtUntil = 0           // server seconds
  const waiters = new Set<() => void>()
  const wake = (): void => { for (const w of [...waiters]) w() }

  sock.on('data', (chunk: string) => {
    for (const e of reader.feed(chunk)) {
      if (e.type === 'line') { const r = rewardIn(e.text); if (r && !reward) reward = r }
      if (e.type === 'prompt' && e.time) lastPrompt = e.time
      if (e.type === 'roundtime') rtUntil = Math.max(rtUntil, e.until)
      since.push(e)
    }
    wake()
  })
  sock.on('error', (e) => { failure ??= e; wake() })
  sock.on('close', () => { closed = true; wake() })
  const onAbort = (): void => { failure ??= opts.signal!.reason instanceof Error ? opts.signal!.reason : new Error('aborted'); sock.destroy() }
  opts.signal?.addEventListener('abort', onAbort, { once: true })

  /** Resolve once `done()` holds; reject on close, error, abort or timeout. */
  const until = (done: () => boolean, ms: number, what: string): Promise<void> => new Promise((resolve, reject) => {
    const check = (): void => {
      if (failure) { finish(); reject(failure); return }
      if (done())  { finish(); resolve(); return }
      if (closed)  { finish(); reject(new Error(`the game closed the connection while waiting for ${what}`)) }
    }
    const timer = setTimeout(() => { finish(); reject(new Error(`timed out waiting for ${what}`)) }, ms)
    const finish = (): void => { clearTimeout(timer); waiters.delete(check) }
    waiters.add(check)
    check()
  })

  const send = (cmd: string): void => { since = []; log(`> ${cmd}`); sock.write(cmd + '\n', 'latin1') }
  const prompted = (): boolean => since.some(e => e.type === 'prompt')
  const report = (kind: CapturedKind): HoldingItem[] | null => {
    for (const e of since) if (e.type === 'report' && e.kind === kind) return e.items
    return null
  }
  /** Sit out any roundtime the last command left. Both ends are the server's clock. */
  const waitRoundtime = async (): Promise<void> => {
    const secs = rtUntil - lastPrompt
    if (secs > 0) await sleep(Math.min(secs, 15) * 1000 + 250, opts.signal)
  }

  /** Send a command, retrying once if the game says to wait out roundtime first. */
  const command = async (cmd: string, done: () => boolean, ms: number): Promise<boolean> => {
    for (let attempt = 0; attempt < 3; attempt++) {
      await waitRoundtime()
      send(cmd)
      try {
        await until(() => done() || since.some(e => e.type === 'line' && WAIT_RE.test(e.text)), ms, cmd)
      } catch (err) {
        if (closed || failure) throw err
        return false                                 // no answer in time: carry on without it
      }
      const wait = since.find((e): e is Extract<StreamEvent, { type: 'line' }> => e.type === 'line' && WAIT_RE.test(e.text))
      if (!wait || done()) return true
      await sleep(Number(WAIT_RE.exec(wait.text)![1]) * 1000 + 250, opts.signal)
    }
    return done()
  }

  try {
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('could not reach the game server (10s)')), 10_000)
      sock.once('connect', () => { clearTimeout(t); resolve() })
      sock.once('error', (e) => { clearTimeout(t); reject(e) })
      if (!opts.connect) sock.connect(launch.port, launch.host)
    })
    // The same handshake GameConnection.connectDirect uses for players (Lich's, to the
    // byte), so a character logged in here gets the same output a player's would.
    sock.write(launch.key + '\n', 'latin1')
    sock.write('/FE:WRAYTH /VERSION:1.0.1.28 /P:WIN_UNKNOWN /XML\n', 'latin1')
    for (const delay of [300, 600]) setTimeout(() => { if (!sock.destroyed) sock.write('<c>\n', 'latin1') }, delay)

    // The reward is announced in the welcome text, before the first prompt.
    await until(() => since.some(e => e.type === 'prompt'), 45_000, 'the first prompt')

    const out: LoginOutcome = { reward: '', notes }
    if (opts.inventory) {
      await command('look in my portal', prompted, 10_000)
      if (await command('inventory list', () => report('inv') != null, 10_000)) out.inv = report('inv') ?? undefined
      else notes.push('inventory list: no report')
      // Only the report ends this wait, not any prompt: room chatter brings prompts of
      // its own, and one landing before the sheet would read as "no vault". The game
      // sends the urchin's sheet in the same response as the command's echo, so a short
      // timeout is enough to cover a refusal (no runners) without a report.
      if (await command('vault standard', () => report('vault') != null, 8_000)) out.vault = report('vault')!
      else notes.push(`vault standard: ${lastLine() || 'no report'}`)
    }
    out.reward = reward ?? 'already claimed'

    // Leave properly. A QUIT refused (in combat, say) still ends in the close below.
    try {
      await waitRoundtime()
      send('quit')
      await until(() => closed, 10_000, 'the game to close after QUIT')
    } catch { /* destroyed in finally either way */ }
    return out
  } finally {
    opts.signal?.removeEventListener('abort', onAbort)
    sock.destroy()
  }

  /** The last thing the game said, for a note when a command didn't give a report. */
  function lastLine(): string {
    for (let i = since.length - 1; i >= 0; i--) {
      const e = since[i]!
      if (e.type === 'line' && e.text.trim()) return e.text.trim().slice(0, 140)
    }
    return ''
  }
}
