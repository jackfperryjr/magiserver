/* Ad-hoc e2e for switching between running sessions — run: npx tsx test-watch.ts
 * Real gateway + WebSockets over a temp DATA_DIR with a plain (unpaid) account, since
 * watch mode is open to every signed-in account, and two sessions
 * ("phone" and "desk"). Covers: the session list, watching, coming back with the
 * scrollback (?replay=1), an ordinary reconnect NOT repeating it, the replayed flag,
 * a watch on a dead session falling back to the client's own, the batched replay
 * (&batch=1) and permessage-deflate being negotiated. */
import { createServer } from 'http'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { AddressInfo } from 'net'
import { WebSocket } from 'ws'
import { UserRegistry } from './src/user-context'
import { AccountStore } from './src/accounts'
import { attachGateway } from './src/gateway'
import { Session, type ServerContext } from './src/session'

let failures = 0
function check(label: string, cond: boolean): void {
  console.log(`${cond ? '  ok  ' : ' FAIL '} ${label}`)
  if (!cond) failures++
}
interface Row { conn: string; charName: string; connected: boolean; current: boolean }
interface Client { ws: WebSocket; data: [string, unknown][]; batches: [string[], unknown][]; list: () => Promise<Row[]>; close: () => Promise<void> }

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'magiloom-watch-'))
  const users = new UserRegistry(dir)
  const accounts = new AccountStore(dir)
  const reg = accounts.register('jack@example.com', 'password123')
  if (!reg.ok) throw new Error('register failed')
  const acct = { ...reg.account }
  accounts.accountForToken = () => acct as never

  // Sessions are private to the gateway; catch each as it is first attached to.
  const made: Session[] = []
  const add = Session.prototype.addClient
  Session.prototype.addClient = function (this: Session, ...a: Parameters<typeof add>) {
    if (!made.includes(this)) made.push(this)
    return add.apply(this, a)
  }

  const http = createServer()
  attachGateway(http, users, { dataDir: dir, map: { on() {}, off() {} }, hub: { register() {}, deregister() {} } } as unknown as ServerContext, accounts)
  await new Promise<void>(r => http.listen(0, '127.0.0.1', r))
  const port = (http.address() as AddressInfo).port

  const connect = async (conn: string, extra = ''): Promise<Client> => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?conn=${conn}&auth=x${extra}`)
    const data: [string, unknown][] = []
    const batches: [string[], unknown][] = []
    let pending: ((r: Row[]) => void) | null = null
    ws.on('message', raw => {
      const m = JSON.parse(String(raw)) as { t: string; channel?: string; args?: unknown[]; result?: Row[] }
      if (m.t === 'event' && m.channel === 'game:data') data.push([String(m.args![0]), m.args![1]])
      if (m.t === 'event' && m.channel === 'game:dataBatch') batches.push([m.args![0] as string[], m.args![1]])
      if (m.t === 'result') pending?.(m.result!)
    })
    await new Promise<void>((res, rej) => { ws.on('open', () => res()); ws.on('error', rej) })
    const list = () => new Promise<Row[]>(r => { pending = r; ws.send(JSON.stringify({ t: 'invoke', id: 1, channel: 'session:list' })) })
    const close = () => new Promise<void>(r => { ws.on('close', () => setTimeout(r, 30)); ws.close() })
    return { ws, data, batches, list, close }
  }
  const play = (s: Session, name: string) => {
    const p = s as unknown as { charName: string; gameConn: { getStatus: () => string; emit: (e: string, d: string) => void } }
    p.charName = name
    p.gameConn.getStatus = () => 'connected'
    p.gameConn.emit('data', `${name} says hello\n`)
  }

  try {
    const phone = await connect('phone'); await phone.list(); play(made[0]!, 'Refia')
    const desk = await connect('desk');   await desk.list();  play(made[1]!, 'Penello')
    let rows = await phone.list()
    check('list shows both sessions', rows.length === 2 && rows.every(r => r.connected))
    check('own session is current', rows.find(r => r.current)?.charName === 'Refia')
    check('live output is not flagged replayed', phone.data.length === 1 && phone.data[0]![1] !== true)
    check('permessage-deflate is negotiated', phone.ws.extensions.includes('permessage-deflate'))

    await phone.close()
    const watch = await connect('phone', '&watch=desk&replay=1')
    rows = await watch.list()
    check('watching: the other session is current', rows.find(r => r.current)?.conn === 'desk')
    check('own session is still listed and live', rows.some(r => r.conn === 'phone' && r.connected && r.charName === 'Refia'))
    check('watching replays its scrollback, flagged', watch.data.length === 1 && /Penello/.test(watch.data[0]![0]) && watch.data[0]![1] === true)

    await watch.close()
    const back = await connect('phone', '&replay=1')
    rows = await back.list()
    check('back on own session', rows.find(r => r.current)?.conn === 'phone')
    check('coming back replays own scrollback only', back.data.length === 1 && /Refia/.test(back.data[0]![0]) && back.data[0]![1] === true)

    await back.close()
    const batched = await connect('phone', '&watch=desk&replay=1&batch=1')
    await batched.list()
    check('a batch client gets the replay as one game:dataBatch, flagged',
      batched.batches.length === 1 && batched.batches[0]![1] === true && batched.batches[0]![0].some(c => /Penello/.test(c)))
    check('…and no per-chunk game:data for it', batched.data.length === 0)
    await batched.close()

    const blip = await connect('phone')
    await blip.list()
    check('an ordinary reconnect does not repeat it', blip.data.length === 0)
    await blip.close()

    const gone = await connect('phone', '&watch=nope&replay=1')
    rows = await gone.list()
    check('watching a session that ended falls back to own', rows.find(r => r.current)?.conn === 'phone')
    await gone.close(); await desk.close()
  } finally {
    Session.prototype.addClient = add
    for (const s of made) s.dispose()
    users.dispose()
    http.closeAllConnections(); http.close()
    rmSync(dir, { recursive: true, force: true })
  }
  console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED')
  process.exit(failures ? 1 : 0)
}
void main()
