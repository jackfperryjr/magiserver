/* Ad-hoc e2e for GitHub → profiles sync — run: npx tsx test-profile-sync.ts
 * Stands up the real POST /sync/profiles handler on a throwaway HTTP server over a
 * temp DATA_DIR, with a real AccountStore + UserRegistry, and covers: off by
 * default, token auth (bad/wrong-account/rotated), the repo overwriting server
 * files, name/size validation that writes nothing, never deleting files missing
 * from a push, custom/ .lic scripts alongside profiles/, reading pre-custom/ lock
 * records, the edit lock following the latest push, and turning sync off. */
import { createServer, type Server } from 'http'
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { AddressInfo } from 'net'
import { UserRegistry } from './src/user-context'
import { AccountStore } from './src/accounts'
import { handleProfileSyncPush } from './src/profile-sync-route'
import { userLichHome } from './src/lich-home'

let failures = 0
function check(label: string, cond: boolean): void {
  console.log(`${cond ? '  ok  ' : ' FAIL '} ${label}`)
  if (!cond) failures++
}

async function main(): Promise<void> {
const dir = mkdtempSync(join(tmpdir(), 'magiloom-psync-'))
let server: Server | null = null
try {
  const users = new UserRegistry(dir)
  const accounts = new AccountStore(dir)
  const reg = accounts.register('jack@example.com', 'password123')
  const other = accounts.register('someone@example.com', 'password123')
  if (!reg.ok || !other.ok) throw new Error('register failed')
  const user = users.get(`acct-${reg.account.id}`)
  const sync = user.profileSync

  server = createServer((req, res) => { void handleProfileSyncPush(req, res, { users, accounts, dataDir: dir }) })
  await new Promise<void>(r => server!.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/sync/profiles`
  const push = async (token: string, body: unknown) => {
    const r = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    return { status: r.status, json: await r.json() as { ok: boolean; error?: string; written?: string[] } }
  }
  const profiles = join(userLichHome(dir, user.userId), 'scripts', 'profiles')
  const custom = join(userLichHome(dir, user.userId), 'scripts', 'custom')
  const onServer = (n: string, d = profiles) => existsSync(join(d, n)) ? readFileSync(join(d, n), 'utf8') : null

  check('off by default', sync.status().enabled === false && sync.status().hasToken === false)

  const token = sync.rotateToken(reg.account.id)
  check('token is mlps_<id>_<hex>', new RegExp(`^mlps_${reg.account.id}_[0-9a-f]{64}$`).test(token))
  check('only the hash is stored', !readFileSync(join(user.dir, 'profile-sync.json'), 'utf8').includes(token.split('_')[2]!))

  const files = [{ name: 'Refia-setup.yaml', content: 'hometown: Crossing\n' }]
  let r = await push(token, { files })
  check('push refused while sync is off (403)', r.status === 403 && !onServer('Refia-setup.yaml'))

  sync.setEnabled(true)
  // A Lantern-side copy that the repo should overwrite, plus one the repo doesn't have.
  mkdirSync(profiles, { recursive: true })
  writeFileSync(join(profiles, 'Refia-setup.yaml'), 'hometown: Shard\n')
  writeFileSync(join(profiles, 'Penello-setup.yaml'), 'hometown: Riverhaven\n')

  r = await push('mlps_' + reg.account.id + '_' + '0'.repeat(64), { files })
  check('wrong secret → 401', r.status === 401)
  r = await push(token.replace(reg.account.id, other.account.id), { files })
  check("right secret, someone else's id → 401", r.status === 401)
  r = await push('not-a-token', { files })
  check('garbage token → 401', r.status === 401)

  let seen = 0
  sync.on('changed', () => seen++)
  r = await push(token, { repo: 'jack/dragonrealms', commit: 'abc1234', files: [...files, { name: 'Cathyrine-setup.yaml', content: 'x: 1\n' }] })
  check('valid push → 200 with the written list', r.status === 200 && r.json.written?.join() === 'profiles/Refia-setup.yaml,profiles/Cathyrine-setup.yaml')
  check('repo wins: server copy overwritten', onServer('Refia-setup.yaml') === 'hometown: Crossing\n')
  check('new file created', onServer('Cathyrine-setup.yaml') === 'x: 1\n')
  check('file absent from the push is NOT deleted', onServer('Penello-setup.yaml') === 'hometown: Riverhaven\n')
  check('sessions are told', seen === 1)
  check('commit + repo recorded', sync.status().lastSync?.commit === 'abc1234' && sync.status().lastSync?.repo === 'jack/dragonrealms')
  check('pushed files are locked', sync.isManaged('profiles/Refia-setup.yaml') && sync.isManaged('profiles/cathyrine-setup.yaml'))
  check('untouched file is not locked', !sync.isManaged('profiles/Penello-setup.yaml'))
  check('same name in the other folder is not locked', !sync.isManaged('custom/Refia-setup.yaml'))

  // custom/ .lic scripts ride the same push.
  mkdirSync(custom, { recursive: true })
  writeFileSync(join(custom, 'local-only.lic'), 'echo "mine"\n')
  r = await push(token, { files: [...files, { dir: 'custom', name: 'pick2.lic', content: 'echo "repo"\n' }, { dir: 'profiles', name: 'Cathyrine-setup.yaml', content: 'x: 1\n' }] })
  check('custom script push → 200', r.status === 200 && r.json.written?.join() === 'profiles/Refia-setup.yaml,custom/pick2.lic,profiles/Cathyrine-setup.yaml')
  check('script lands in custom/', onServer('pick2.lic', custom) === 'echo "repo"\n')
  check('script not in the push is NOT deleted', onServer('local-only.lic', custom) === 'echo "mine"\n')
  check('synced script is locked', sync.isManaged('custom/pick2.lic') && sync.isManaged('custom\\PICK2.lic'))
  check('unsynced script is not locked', !sync.isManaged('custom/local-only.lic'))
  check('status lists folder-qualified paths', sync.status().managed.join() === 'profiles/Refia-setup.yaml,custom/pick2.lic,profiles/Cathyrine-setup.yaml')
  for (const [label, bad] of [
    ['yaml in custom/', { dir: 'custom', name: 'Refia-setup.yaml' }], ['lic in profiles/', { dir: 'profiles', name: 'pick2.lic' }],
    ['unknown folder', { dir: 'lib', name: 'x.lic' }], ['traversal folder', { dir: '../custom', name: 'x.lic' }],
    ['lic traversal', { dir: 'custom', name: '../x.lic' }],
  ] as const) {
    r = await push(token, { files: [{ dir: 'custom', name: 'pick2.lic', content: 'CHANGED\n' }, { ...bad, content: 'x' }] })
    check(`${label} rejected and nothing written`, r.status === 400 && onServer('pick2.lic', custom) === 'echo "repo"\n')
  }
  r = await push(token, { files: [{ dir: 'custom', name: 'pick2.lic', content: 'a' }, { dir: 'custom', name: 'PICK2.lic', content: 'b' }] })
  check('duplicate within a folder rejected', r.status === 400)

  for (const [label, bad] of [
    ['path traversal', '../evil.yaml'], ['subdir', 'x/Refia-setup.yaml'], ['not yaml', 'Refia.lic'], ['dotfile', '.hidden.yaml'],
  ] as const) {
    r = await push(token, { files: [{ name: 'Refia-setup.yaml', content: 'CHANGED\n' }, { name: bad, content: 'x' }] })
    check(`${label} rejected and nothing written`, r.status === 400 && onServer('Refia-setup.yaml') === 'hometown: Crossing\n')
  }
  r = await push(token, { files: [{ name: 'Big-setup.yaml', content: 'x'.repeat(1024 * 1024 + 1) }] })
  check('file over 1 MB rejected', r.status === 400 && !onServer('Big-setup.yaml'))
  r = await push(token, { files: [] })
  check('empty push rejected', r.status === 400)

  // The lock follows the LATEST push (a full snapshot), so a file dropped from the
  // repo is unlocked rather than locked forever.
  r = await push(token, { files })
  check('next push replaces the locked set', sync.isManaged('profiles/Refia-setup.yaml') && !sync.isManaged('profiles/Cathyrine-setup.yaml') && !sync.isManaged('custom/pick2.lic'))

  // A record written before custom/ sync holds bare profile names.
  sync.recordSync({ at: Date.now(), files: ['Refia-setup.yaml'] })
  check('legacy bare names still lock profiles/', sync.isManaged('profiles/Refia-setup.yaml') && !sync.isManaged('custom/Refia-setup.yaml'))
  check('legacy bare names come out folder-qualified', sync.status().managed.join() === 'profiles/Refia-setup.yaml')

  const rotated = sync.rotateToken(reg.account.id)
  r = await push(token, { files })
  check('rotating kills the old token', r.status === 401)
  r = await push(rotated, { files })
  check('new token works', r.status === 200)

  sync.setEnabled(false)
  check('turning sync off unlocks everything', !sync.isManaged('profiles/Refia-setup.yaml') && sync.status().managed.length === 0)
  check('…and keeps the token', sync.status().hasToken)
  const fresh = new UserRegistry(dir)
  check('persists across a restart', fresh.get(`acct-${reg.account.id}`).profileSync.status().lastSync?.files.join() === 'profiles/Refia-setup.yaml')
  fresh.dispose(); users.dispose()   // their broadcast buses poll, which would keep the process alive
} finally {
  server?.closeAllConnections()
  server?.close()
  rmSync(dir, { recursive: true, force: true })
}
}

main().then(() => {
  if (failures) { console.log(`\n${failures} FAILED`); process.exit(1) }
  console.log('\nALL PASSED')
}, (e) => { console.error(e); process.exit(1) })
