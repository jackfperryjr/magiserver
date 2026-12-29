/* Checks for mission control, server side — run: npx tsx test-mission.ts
 * The script-line parser (shapes copied from real Lich logs), the per-character
 * tracker (scripts, mode, t2/hunt activity, vitals, roundtime, death, skills, idle),
 * the account board, and the read-only control connection. */
import { EventEmitter } from 'events'
import { parseScriptLine, unRubyArray } from './src/lib/script-status'
import { CharStatusTracker, IDLE_AFTER_MS } from './src/lib/char-status'
import { GameLineReader } from './src/lib/game-lines'
import { MissionBoard } from './src/lib/mission-board'
import { attachControlClient } from './src/control-client'
import type { UserContext } from './src/user-context'
import type { Session } from './src/session'

let failures = 0
function check(label: string, cond: boolean): void {
  console.log(`${cond ? '  ok  ' : ' FAIL '} ${label}`)
  if (!cond) failures++
}
const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

// ── parseScriptLine ─────────────────────────────────────────────────────────────
{
  check('array title unwrapped', unRubyArray('["Forging"]') === 'Forging')
  check('multi-entry array joined', unRubyArray('["a", "b"]') === 'a, b')
  check('plain text untouched', unRubyArray('Archon boxes') === 'Archon boxes')

  check('script start', eq(parseScriptLine('--- Lich: go2 active.'), { kind: 'started', script: 'go2' }))
  check('custom script start drops custom/', eq(parseScriptLine('--- Lich: custom/pick2 active.'), { kind: 'started', script: 'pick2' }))
  check('script exit', eq(parseScriptLine('--- Lich: bescort has exited.'), { kind: 'exited', script: 'bescort' }))
  check('pause', eq(parseScriptLine('--- Lich: t2 paused.'), { kind: 'paused', script: 't2' }))
  check('unpause', eq(parseScriptLine('--- Lich: hunting-buddy unpaused.'), { kind: 'unpaused', script: 'hunting-buddy' }))
  check(';list reply', eq(parseScriptLine('--- Lich: t2, hunting-buddy (paused), sanowret-crystal'),
    { kind: 'list', scripts: [{ name: 't2', paused: false }, { name: 'hunting-buddy', paused: true }, { name: 'sanowret-crystal', paused: false }] }))
  check(';list empty', eq(parseScriptLine('--- Lich: no active scripts'), { kind: 'list', scripts: [] }))
  check('Lich prose is not a list', parseScriptLine("--- Lich: error: undefined local variable or method 'custom_require' for module Lich::Common") === null)
  check('"already paused" is not a list', parseScriptLine('--- Lich: t2 is already paused.') === null)

  check('t2 step (echo form)', eq(parseScriptLine('[t2: ***STATUS*** Starting (35) ["Forging"]]'), { kind: 't2-step', name: 'Forging', start: 35 }))
  check('t2 done', eq(parseScriptLine('[t2: ***STATUS*** Completed ["Forging"] in 1h:02m:13s]'), { kind: 't2-done', name: 'Forging', took: '1h:02m:13s' }))
  check('t2 EXECUTE is a plain status', eq(parseScriptLine('[t2: ***STATUS*** EXECUTE burgle start]'), { kind: 'status', script: 't2', text: 'EXECUTE burgle start' }))
  check('t2 out of work', eq(parseScriptLine('Ran out of things to do - please read the T2 tutorial if you see this message.'), { kind: 't2-idle' }))
  check('hunt start (bare DRC.message form)', eq(parseScriptLine(`***STATUS*** Beginning hunt '["d1"]' for '30' minutes`), { kind: 'hunt-start', zone: 'd1', minutes: 30 }))
  check('hunt time left', eq(parseScriptLine('***STATUS*** 12 minutes of hunting remaining'), { kind: 'hunt-left', minutes: 12 }))
  check('routine hunt stop', eq(parseScriptLine('***STATUS*** Stopping because time'), { kind: 'hunt-stop', reason: 'time', urgent: false }))
  check('bleeding stop is urgent', eq(parseScriptLine('***STATUS*** Stopping all hunting because bleeding'), { kind: 'hunt-stop', reason: 'bleeding', urgent: true }))
  check('low health is urgent', parseScriptLine('***STATUS*** Exiting because low health: 40 < 50')?.kind === 'hunt-stop'
    && (parseScriptLine('***STATUS*** Exiting because low health: 40 < 50') as { urgent: boolean }).urgent)
  check('other script status keeps its script', eq(parseScriptLine('[safe-room: ***STATUS*** No wounds, skipping healing]'), { kind: 'status', script: 'safe-room', text: 'No wounds, skipping healing' }))
  check('t2 script error', parseScriptLine("ERROR executing burgle: undefined method 'x'")?.kind === 'error')
  check('ordinary game text ignored', parseScriptLine('You draw back the string of your bow.') === null)
  check('speech in brackets ignored', parseScriptLine('[Refia: nice weather]') === null)
}

// ── The headless wire form ──────────────────────────────────────────────────────
// magiserver runs Lich --without-frontend with a detachable client, so Lich treats
// the client as "profanity": respond() sends script output PLAIN and entity-encoded,
// no mono block (Lich5 global_defs.rb respond, login_helpers resolve_headless_frontend).
{
  const t = new CharStatusTracker(0)
  t.connected(0)
  t.feed(`--- Lich: t2 active.\r\n[t2: ***STATUS*** Starting (35) [&quot;Forging&quot;]]\r\n`, 0)
  check('entity-encoded plain echo parsed', t.snapshot(0).t2?.name === 'Forging')
  // DR leaves a stream open until the prompt; a script line can land inside it.
  t.feed(`<pushStream id="combat"/>You swing.\n[t2: ***STATUS*** Starting (35) [&quot;Bows&quot;]]\n`, 0)
  check('script line inside an open stream still counts', t.snapshot(0).t2?.name === 'Bows')
  check('stream text is not a card line', !t.snapshot(0).lines.includes('You swing.'))
  t.feed(`<prompt time="1">&gt;</prompt>Back in main.\n`, 0)
  check('main text after the prompt is a card line', t.snapshot(0).lines.includes('Back in main.'))
}

// ── GameLineReader mono option ──────────────────────────────────────────────────
{
  const chunk = `<output class="mono"/>\r\n[t2: ***STATUS*** Starting (35) [&quot;Forging&quot;]]\r\n<output class=""/>\r\n`
  check('mono hidden by default', new GameLineReader().feed(chunk).filter(l => !l.separator).length === 0)
  const lines = new GameLineReader({ mono: true }).feed(chunk).filter(l => !l.separator).map(l => l.text)
  check('mono kept with the option, entities decoded', lines[0] === '[t2: ***STATUS*** Starting (35) ["Forging"]]')
}

// ── CharStatusTracker ───────────────────────────────────────────────────────────
{
  let now = 1_000_000
  const t = new CharStatusTracker(now)
  t.setName('Refia')
  t.connected(now)
  check('name kept across connect', t.snapshot(now).name === 'Refia')
  check('starts idle', t.snapshot(now).mode === 'idle')

  t.feed('--- Lich: sanowret-crystal active.\n', now)
  check('background script is not scripting', t.snapshot(now).mode === 'idle' && t.snapshot(now).activity === null)

  t.command(now)
  check('a player command means by hand', t.snapshot(now).mode === 'hand')
  check('by hand fades after the window', t.snapshot(now + 11 * 60_000).mode === 'idle')

  now += 1000
  t.feed('--- Lich: t2 active.\n[t2: ***STATUS*** Starting (35) ["Forging"]]\n', now)
  t.feed('--- Lich: forge active.\n', now)
  let snap = t.snapshot(now)
  check('working script means scripted', snap.mode === 'scripted')
  check('activity names the leaf script', snap.activity?.text === 'Forging')
  check('activity detail names the t2 step', snap.activity?.detail === 't2: Forging')
  check('t2 step recorded', snap.t2?.name === 'Forging' && snap.t2.start === 35)

  t.feed('--- Lich: forge has exited.\n--- Lich: hunting-buddy active.\n', now)
  t.feed(`<pushBold/>***STATUS*** Beginning hunt '["d1"]' for '30' minutes<popBold/>\n`, now)
  t.feed('<pushBold/>***STATUS*** 12 minutes of hunting remaining<popBold/>\n', now)
  snap = t.snapshot(now)
  check('hunt activity', snap.activity?.text === 'Hunting' && snap.activity.detail === 't2: Forging · d1 · 12 min left')

  t.feed('--- Lich: hunting-buddy paused.\n', now)
  check('paused shows in the detail', t.snapshot(now).activity?.detail.startsWith('paused') === true)
  t.feed('--- Lich: hunting-buddy unpaused.\n', now)

  const raised = t.feed('<pushBold/>***STATUS*** Stopping all hunting because bleeding<popBold/>\n', now)
  check('urgent hunt stop raised', raised.length === 1 && raised[0]!.level === 'urgent')
  check('routine stop not raised', t.feed('<pushBold/>***STATUS*** Stopping because time<popBold/>\n', now).length === 0)

  // vitals, posture, hidden, room
  t.feed(`<progressBar id='health' value='92' text='health 92%' left='0%' width='25%'/><progressBar id='mana' value='74' text='mana 74%'/>`, now)
  t.feed(`<indicator id='IconHIDDEN' visible='y'/><indicator id='IconSTANDING' visible='y'/>`, now)
  t.feed(`<streamWindow id='room' title='Room' subtitle=" - [Vela'Tohr Woods, Blighted Tangle] (4219310)" location='center' target='drop' ifClosed='' resident='true'/><nav rm='4219310'/>`, now)
  snap = t.snapshot(now)
  check('vitals parsed', snap.vitals.health === 92 && snap.vitals.mana === 74)
  check('hidden and posture', snap.hidden && snap.posture === 'Standing')
  check('room name and id', snap.room?.name === "Vela'Tohr Woods, Blighted Tangle" && snap.room.id === 4219310)

  // roundtime through the prompt clock (server 5000s; RT ends at 5003s)
  t.feed(`<prompt time="5000">&gt;</prompt>`, now)
  t.feed(`<roundTime value='5003'/>`, now)
  check('roundtime in local ms', t.snapshot(now).rtUntil === now + 3000)
  check('roundtime expires', t.snapshot(now + 3001).rtUntil === null)

  // skills: first sighting is the baseline; gains rank; locking logs an event
  // (the real wire shape, from Refia's XML logs: the name is a <d> link)
  t.feed(`<component id='exp Bow'><d cmd='skill Bow'>  Bow</d>: 549 59%  [30/34]</component>`, now)
  t.feed(`<component id='exp Skinning'><d cmd='skill Skinning'>  Skinning</d>: 310 10%  [ 5/34]</component>`, now)
  t.feed(`<component id='exp Arcana'><d cmd='skill Arcana'>  Arcana</d>: 1660 99%  [26/34]</component>`, now)
  t.feed(`<component id='exp Bow'><d cmd='skill Bow'>  Bow</d>: 549 70%  [34/34]</component>`, now)
  t.feed(`<component id='exp Arcana'><d cmd='skill Arcana'>  Arcana</d>: 1661 02%  [ 5/34]</component>`, now)
  snap = t.snapshot(now)
  check('moving skills ranked by ranks gained', eq(snap.skills.map(x => [x.name, x.gained]), [['Bow', 0.11], ['Arcana', 0.03]]))
  check('a rank-up that drains mindstate still counts as moving', snap.skills[1]?.mind === 5)
  check('a skill that has not moved is left out', !snap.skills.some(x => x.name === 'Skinning'))
  check('lock logged as info', snap.events.some(e => e.kind === 'locked' && e.level === 'info'))
  t.feed(`<component id='exp Bow'><d cmd='skill Bow'>  Bow</d>: 549 71%  [33/34]</component>`, now)
  t.feed(`<component id='exp Bow'><d cmd='skill Bow'>  Bow</d>: 549 72%  [34/34]</component>`, now)
  check('hovering at the lock is announced once', t.snapshot(now).events.filter(e => e.kind === 'locked').length === 1)
  t.feed(`<component id='exp Bow'><d cmd='skill Bow'>  Bow</d>: 550 10%  [20/34]</component>`, now)
  t.feed(`<component id='exp Bow'><d cmd='skill Bow'>  Bow</d>: 550 40%  [34/34]</component>`, now)
  check('a fresh lock after draining is announced again', t.snapshot(now).events.filter(e => e.kind === 'locked').length === 2)

  // lines skip script chatter
  t.feed('You draw back the string of your bow.\n[t2]>stow bow\n--- Lich: go2 active.\n', now)
  snap = t.snapshot(now)
  check('game line kept', snap.lines[snap.lines.length - 1] === 'You draw back the string of your bow.')
  check('command echo and Lich lines left out', !snap.lines.some(l => l.startsWith('[t2]>') || l.startsWith('---')))

  // death
  const died = t.feed(`<indicator id='IconDEAD' visible='y'/>`, now)
  check('death raised once', died.length === 1 && died[0]!.kind === 'death' && t.feed(`<indicator id='IconDEAD' visible='y'/>`, now).length === 0)

  // idle: everything exits, then 10 minutes pass
  t.feed('--- Lich: no active scripts\n', now)
  check('list reconciles to empty', t.snapshot(now).scripts.length === 0)
  check('no idle alert early', t.tick(now + IDLE_AFTER_MS - 1) === null)
  const idle = t.tick(now + IDLE_AFTER_MS)
  check('idle alert after 10 minutes', idle?.kind === 'idle' && idle.level === 'warn')
  check('idle alert only once', t.tick(now + IDLE_AFTER_MS + 60_000) === null)
  t.feed('--- Lich: go2 active.\n', now + IDLE_AFTER_MS + 61_000)
  t.feed('--- Lich: go2 has exited.\n', now + IDLE_AFTER_MS + 62_000)
  check('re-arms after scripting again', t.tick(now + 2 * IDLE_AFTER_MS + 63_000)?.kind === 'idle')

  const off = t.disconnected(now)
  check('disconnect event', off.kind === 'disconnect' && !t.snapshot(now).connected)
}
{
  const t = new CharStatusTracker(0)
  t.connected(0)
  t.command(0)
  t.feed('--- Lich: sanowret-crystal active.\n', 0)
  check('never scripted → no idle alert', t.tick(IDLE_AFTER_MS * 3) === null)
}
{
  // A tag split across chunks still parses.
  const t = new CharStatusTracker(0)
  t.connected(0)
  t.feed(`<progressBar id='hea`, 0)
  t.feed(`lth' value='55'/>`, 0)
  check('split tag joined', t.snapshot(0).vitals.health === 55)
}

// ── MissionBoard + control client ───────────────────────────────────────────────
async function boardChecks(): Promise<void> {
  const board = new MissionBoard()
  const seen: string[] = []
  board.on('update', (c: string) => seen.push('u:' + c))
  board.on('remove', (c: string) => seen.push('r:' + c))
  const snap = new CharStatusTracker(0).snapshot(0)
  board.update('a', { ...snap, name: 'Refia' })
  board.update('b', { ...snap, name: 'Jackreous' })
  board.remove('a')
  board.remove('a')
  check('board events', eq(seen, ['u:a', 'u:b', 'r:a']))
  check('board snapshot carries conn', eq(board.snapshot().map(e => [e.conn, e.name]), [['b', 'Jackreous']]))

  class FakeWs extends EventEmitter {
    readyState = 1
    sent: Array<{ t: string; channel?: string; id?: number; ok?: boolean; args?: unknown[]; result?: unknown; error?: string }> = []
    send(s: string) { this.sent.push(JSON.parse(s)) }
  }
  const ws = new FakeWs()
  const sentCmds: string[] = []
  const fakeSession = { invoke: async (ch: string, a: unknown[]) => { if (ch === 'game:send') sentCmds.push(String(a[0])) } } as unknown as Session
  attachControlClient(ws as never, { mission: board } as unknown as UserContext, (c) => (c === 'b' ? fakeSession : undefined))
  check('snapshot on attach', ws.sent[0]?.channel === 'control:snapshot' && (ws.sent[0].args?.[0] as unknown[]).length === 1)

  board.update('c', { ...snap, name: 'Cathyrine' })
  board.remove('c')
  check('updates and removes forwarded', ws.sent.some(m => m.channel === 'control:update') && ws.sent.some(m => m.channel === 'control:remove'))

  const flush = () => new Promise(r => setImmediate(r))
  ws.emit('message', Buffer.from(JSON.stringify({ t: 'invoke', id: 1, channel: 'control:send', args: ['b', ';pause t2'] })))
  await flush()
  check('send reaches the character', eq(sentCmds, [';pause t2']) && ws.sent.some(m => m.t === 'result' && m.id === 1 && m.ok))

  ws.emit('message', Buffer.from(JSON.stringify({ t: 'invoke', id: 2, channel: 'control:send', args: ['zzz', 'look'] })))
  await flush()
  check('send to an unknown character refused', ws.sent.some(m => m.t === 'result' && m.id === 2 && m.ok === false) && sentCmds.length === 1)

  ws.emit('close')
  const before = ws.sent.length
  board.update('d', { ...snap, name: 'Penello' })
  check('closed client stops hearing the board', ws.sent.length === before && board.listenerCount('update') === 1)
}

void boardChecks().then(() => {
  console.log(failures ? `\n${failures} failure(s)` : '\nall passed')
  process.exit(failures ? 1 : 0)
})
