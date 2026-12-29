import { WebSocket } from 'ws'
import type { UserContext } from './user-context'
import type { Session } from './session'
import type { CharEntry } from './lib/mission-board'

// ── Mission control connection ───────────────────────────────────────────────────
// A read-only WebSocket client (`/ws?control=1`, signed in only) that follows every
// live character on its account through the user's MissionBoard. It owns no game
// session, so opening mission control never starts or holds one.
//
// Events out:  control:snapshot (CharEntry[]) on attach,
//              control:update (CharEntry), control:remove (conn)
// Invokes in:  control:snapshot → CharEntry[]
//              control:send (conn, command) → sends to that character, as typing would

interface InvokeMsg { t: 'invoke'; id: number; channel: string; args?: unknown[] }

export function attachControlClient(
  ws: WebSocket,
  user: UserContext,
  sessionFor: (conn: string) => Session | undefined,
): void {
  const board = user.mission
  const emit = (channel: string, ...args: unknown[]): void => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: 'event', channel, args }))
  }
  const onUpdate = (_conn: string, entry: CharEntry): void => emit('control:update', entry)
  const onRemove = (conn: string): void => emit('control:remove', conn)
  board.on('update', onUpdate)
  board.on('remove', onRemove)
  emit('control:snapshot', board.snapshot())

  const reply = (id: number, ok: boolean, body: { result?: unknown; error?: string }): void => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: 'result', id, ok, ...body }))
  }

  ws.on('message', async (raw) => {
    let msg: InvokeMsg
    try { msg = JSON.parse(raw.toString()) as InvokeMsg } catch { return }
    if (msg.t !== 'invoke') return
    const a = msg.args ?? []
    try {
      switch (msg.channel) {
        case 'control:snapshot':
          reply(msg.id, true, { result: board.snapshot() })
          return
        case 'control:send': {
          const conn = String(a[0] ?? ''), cmd = String(a[1] ?? '')
          // Only a character on this account's board; the lookup is scoped to this
          // user's own sessions by the caller, so a conn id can't reach anyone else's.
          const session = board.has(conn) ? sessionFor(conn) : undefined
          if (!session || !cmd.trim()) { reply(msg.id, false, { error: 'That character is not online.' }); return }
          await session.invoke('game:send', [cmd])
          reply(msg.id, true, { result: true })
          return
        }
        default:
          reply(msg.id, false, { error: `Unknown channel: ${msg.channel}` })
      }
    } catch (err) {
      reply(msg.id, false, { error: String(err) })
    }
  })

  const detach = (): void => { board.off('update', onUpdate); board.off('remove', onRemove) }
  ws.on('close', detach)
  ws.on('error', detach)
}
