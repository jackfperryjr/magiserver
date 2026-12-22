/* Checks for server-side action prompts — run: npx tsx test-action-prompts.ts
 * The line reader (raw StormFront XML → main-window lines + prompt markers) and the
 * watcher: responses to commands stay quiet, unprompted lines surface, remote alerts
 * go out only when nobody is attached or it's speeding up, and a pending prompt is
 * offered to a client that attaches later. */
import { GameLineReader, type GameLine } from './src/lib/game-lines'
import { ActionPromptWatch, type ShownPrompt } from './src/action-prompt-watch'

let failures = 0
function check(label: string, cond: boolean): void {
  console.log(`${cond ? '  ok  ' : ' FAIL '} ${label}`)
  if (!cond) failures++
}
const texts = (ls: GameLine[]) => ls.filter(l => !l.separator).map(l => l.text)

// ── GameLineReader ──────────────────────────────────────────────────────────────
{
  const r = new GameLineReader()
  const out = r.feed(`Stow what?  Type '<d cmd='stow help'>STOW HELP</d>' for details.\n<prompt time="1">&gt;</prompt>\n`)
  check('inline tags kept on one line', texts(out)[0] === "Stow what?  Type 'STOW HELP' for details.")
  check('prompt becomes a separator', out.some(l => l.separator))
  check('prompt text is not a line', !texts(out).includes('>'))
}
{
  const r = new GameLineReader()
  const a = r.feed(`An old man says, "Please <pushBold/>TYPE`)
  const b = r.feed(` RESPOND<popB`)
  const c = r.feed(`old/> now."\n`)
  check('lines and tags split across chunks join up', a.length === 0 && b.length === 0
    && texts(c)[0] === 'An old man says, "Please TYPE RESPOND now."')
}
{
  const r = new GameLineReader()
  const out = r.feed([
    `<style id="roomName" />[Crossing, Town Green]\n<style id=""/>`,
    `<component id='room desc'>Type ROOM to look around.</component>\n`,
    `<clearStream id='inv' ifClosed=''/><pushStream id='inv'/>Your worn items are:\n  a SAY sign\n`,
    `<prompt time="2">&gt;</prompt>After the prompt.\n`,
    `<output class="mono"/>  Type THIS table\n<output class=""/>Back to normal.\n`,
    `<inv id='stow'>in the pack</inv>Plain.\n`,
    `<dialogData id='x'><label value='Type GO'/></dialogData>Done.\n`,
  ].join(''))
  const t = texts(out)
  check('room name skipped', !t.some(x => x.includes('Crossing')))
  check('component text skipped', !t.some(x => x.includes('ROOM')))
  check('another stream skipped until the prompt', !t.some(x => x.includes('worn') || x.includes('SAY sign')))
  check('main text resumes after the prompt', t.includes('After the prompt.'))
  check('mono block skipped', !t.some(x => x.includes('THIS table')) && t.includes('Back to normal.'))
  check('inv payload skipped', t.includes('Plain.') && !t.some(x => x.includes('pack')))
  check('dialog payload skipped', t.includes('Done.'))
  check('entities decoded', texts(r.feed(`A &quot;quote&quot; &amp; more\n`))[0] === 'A "quote" & more')
}

// ── ActionPromptWatch ───────────────────────────────────────────────────────────
function harness(opts: { attached?: boolean; ignores?: string[]; enabled?: boolean; self?: string } = {}) {
  const shown: ShownPrompt[] = [], alerts: ShownPrompt[] = [], cleared: string[] = []
  const state = { attached: opts.attached ?? true }
  const w = new ActionPromptWatch({
    config: () => ({ enabled: opts.enabled ?? true, ignores: opts.ignores ?? [], self: opts.self }),
    show: p => shown.push(p), clear: k => cleared.push(k), alert: p => alerts.push(p),
    attached: () => state.attached,
  })
  w.connected(0)
  return { w, shown, alerts, cleared, state }
}
const T0 = 10 * 60_000   // well past the login quiet window
const CHECK = 'A small sprite flits up to you and says, "Please type RESPOND to show you are here."\n'
const P = '<prompt time="1">&gt;</prompt>\n'

{
  const h = harness()
  h.w.feed(CHECK + P, T0)
  check('unprompted prompt is shown', h.shown.length === 1 && h.shown[0].command === 'respond')
  check('…with the lines before it as context', Array.isArray(h.shown[0].context))
  check('attached + first sighting → no remote alert', h.alerts.length === 0)
}
{
  const h = harness({ attached: false })
  h.w.feed(CHECK + P, T0)
  check('nobody attached → remote alert', h.alerts.length === 1)
  h.w.feed(CHECK + P, T0 + 20_000)
  check('a repeat at a higher level alerts again', h.alerts.length === 2)
  h.w.feed(CHECK + P, T0 + 40_000)
  h.w.feed(CHECK + P, T0 + 60_000)
  check('a repeat at the same level within a minute does not', h.alerts.length === 3)
}
{
  const h = harness({ enabled: false })
  h.w.feed(CHECK + P, T0)
  check('switched off → nothing', h.shown.length === 0)
}
{
  const h = harness()
  h.w.feed(CHECK + P, 5_000)
  check('login quiet window holds a first sighting', h.shown.length === 0)
}
{
  const h = harness()
  h.w.command('stow feet', T0)
  h.w.feed("Stow what?  Type 'STOW HELP' for details.\n" + P, T0)
  h.w.command('exp', T0 + 1)
  h.w.feed('You must SAY HELLO to the clerk first.\n' + P, T0 + 2)
  check('a response to a sent command is quiet', h.shown.length === 0)
  h.w.feed(CHECK + P, T0 + 5_000)
  check('the prompt marker ends the response block', h.shown.length === 1)
}
{
  const h = harness()
  h.w.feed('[custom/pick2]>appraise my box\nYou must SAY HELLO first.\n' + P, T0)
  check('a Lich script echo marks its block as a response', h.shown.length === 0)
}
{
  // Marked Not a prompt: never shown or alerted, even unsolicited and speeding up.
  const key = 'a small sprite flits up to you and says, "please type respond to show you are here."'
  const h = harness({ ignores: [key] })
  for (const t of [0, 60_000, 100_000, 125_000, 135_000, 140_000]) h.w.feed(CHECK + P, T0 + t)
  check('marked Not a prompt, speeding up → never shown or alerted', h.shown.length === 0 && h.alerts.length === 0)
}
{
  const h = harness({ attached: false })
  h.w.feed(CHECK + P, T0)
  check('pending prompt offered to a client that attaches', h.w.pendingPrompt(T0 + 60_000)?.command === 'respond')
  check('…but not after ten minutes', h.w.pendingPrompt(T0 + 11 * 60_000) === null)
  h.w.command('RESPOND', T0 + 1000)
  check('sending its reply (any case, from anywhere) answers it', h.w.pendingPrompt(T0 + 2000) === null && h.cleared.length === 1)
}
{
  const h = harness()
  h.w.feed(CHECK + P, T0)
  h.w.resolve(h.shown[0].key, 'dismissed', T0 + 1)
  check('dismissed → cleared everywhere, nothing pending', h.cleared[0] === h.shown[0].key && h.w.pendingPrompt(T0 + 2) === null)
}
{
  const h = harness()
  h.w.feed(CHECK + CHECK + P, T0)
  check('two copies in one burst are one sighting', h.shown.length === 1 && h.shown[0].seen === 1)
}

{
  // A nudge in prose, with what "it" is on the line before.
  const NUDGE = 'A silly little bee is flying around your head.\nMaybe you should swat it.\n'
  const h = harness({ attached: false })
  h.w.feed(NUDGE + P, T0)
  check('unprompted nudge → shown with the reply worked out', h.shown.length === 1 && h.shown[0].command === 'swat bee')
  check('…and alerted when no window is open', h.alerts.length === 1)
  const s = harness({ attached: false })
  s.w.command('look', T0)
  s.w.feed(NUDGE + P, T0 + 100)
  check('the same text answering a command stays quiet', s.shown.length === 0)
}

{
  // Speech aimed at the character by name, saying nothing to reply: still shown.
  const h = harness({ attached: false, self: 'Refia' })
  h.w.feed('A small rabbit hops up to you and asks, "Are you there, Refia?"\n' + P, T0)
  check('a question by name → shown with an empty reply', h.shown.length === 1 && h.shown[0].command === '')
  h.w.command('look', T0 + 1000)
  check('…and an unrelated command does not answer it', h.w.pendingPrompt(T0 + 2000) !== null)
}
{
  // A staff SEND: through Not a prompt and a recent command, even on another stream.
  const h = harness({ attached: true, ignores: ['[send] are you there?'] })
  h.w.command('look', T0)
  h.w.feed('<pushStream id="thoughts"/>[SEND] Are you there?\n' + P, T0 + 100)
  check('SEND on another stream → shown, urgent, top level',
    h.shown.length === 1 && h.shown[0].urgent && h.shown[0].level === 3)
  check('…and alerted even with a window open', h.alerts.length === 1)
  const q = harness()
  q.w.feed('<pushStream id="thoughts"/>[General] Bob: you should swat it\n' + P, T0)
  check('other-stream text that isn\'t a SEND is ignored', q.shown.length === 0)
}
{
  const r = new GameLineReader({ otherStreams: true })
  const out = r.feed('main one\n<pushStream id="logons"/> * Bob joins\n<prompt time="1">&gt;</prompt>\nmain two\n')
  check('reader: other-stream lines come out marked, main lines unmarked',
    JSON.stringify(out) === JSON.stringify([
      { text: 'main one' }, { text: ' * Bob joins', stream: 'logons' }, { text: '', separator: true }, { text: 'main two' },
    ]))
  const plain = new GameLineReader().feed('<pushStream id="logons"/> * Bob joins\n<prompt time="1">&gt;</prompt>\n')
  check('reader: without the option, other streams stay out', plain.length === 1 && plain[0].separator === true)
}

{
  // Settings → "Send a test": through the real path, whoever is attached.
  const h = harness({ attached: true })
  h.w.test(T0)
  check('test prompt is shown and alerted even with a client attached',
    h.shown.length === 1 && h.alerts.length === 1 && h.shown[0].test === true)
  check('…and offered to a client that attaches (the tapped push)', h.w.pendingPrompt(T0 + 30_000)?.test === true)
  h.w.resolve(h.shown[0].key, 'sent', T0 + 31_000)
  check('…and answered like any other', h.w.pendingPrompt(T0 + 32_000) === null)
}

console.log(failures ? `\n${failures} FAILED` : '\nall passed')
process.exit(failures ? 1 : 0)
