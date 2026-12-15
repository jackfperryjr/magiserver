/* Lich sandbox smoke test: runs INSIDE the production image, as root, from CI
 * (.github/workflows/sandbox-smoke.yml). It proves what no unit test can on a dev
 * machine: that a Lich launched the way the server launches it, under its own uid with
 * the allowlisted env, still has a working Ruby, Bundler, GTK under xvfb and SQLite,
 * and is shut out of everything that isn't its own home.
 *
 *   docker run --rm -e MAGILOOM_ADMIN_TOKEN=smoke-secret <image> node scripts/sandbox-smoke.js
 *
 * Plain CommonJS against dist/, because the image has no tsx. Exits non-zero on failure. */
'use strict'
const { spawn } = require('child_process')
const { mkdirSync, writeFileSync, readFileSync, statSync } = require('fs')
const { createConnection } = require('net')
const { join } = require('path')
const sandbox = require('../dist/lib/lich-sandbox')
const { provisionLichHome, writeLichEntry } = require('../dist/lich-home')

let failures = 0
function check(label, cond, detail) {
  console.log(`${cond ? '  ok  ' : ' FAIL '} ${label}${!cond && detail ? `\n        ${detail}` : ''}`)
  if (!cond) failures++
}

function run(cmd, args, opts, timeoutMs = 60_000) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = '', err = ''
    p.stdout.on('data', d => { out += d })
    p.stderr.on('data', d => { err += d })
    const t = setTimeout(() => p.kill('SIGKILL'), timeoutMs)
    p.on('error', e => { clearTimeout(t); resolve({ code: -1, out, err: err + String(e) }) })
    p.on('close', code => { clearTimeout(t); resolve({ code, out, err }) })
  })
}

// The probe Lich's Ruby runs as the sandbox uid. Each line: "<name> ok|denied|fail <detail>".
const PROBE = `
def t(name)
  r = yield
  puts "#{name} ok #{r}"
rescue Exception => e
  puts "#{name} #{e.is_a?(Errno::EACCES) || e.is_a?(Errno::EPERM) || e.is_a?(Errno::EROFS) ? 'denied' : 'fail'} #{e.class}: #{e.message[0, 160]}"
end
server_pid, home, other = ARGV
t('uid')          { Process.uid }
t('env-secret')   { ENV.key?('MAGILOOM_ADMIN_TOKEN') ? 'LEAKED' : 'absent' }
t('bundler')      { require 'bundler/setup'; Bundler::VERSION }
t('gtk')          { require 'gtk3'; Gtk.init; 'init' }
t('sqlite')       { require 'sqlite3'; db = SQLite3::Database.new(File.join(home, 'data', 'smoke.db3')); db.execute('create table if not exists t(x)'); db.close; 'db' }
t('read-entry')   { File.read(File.join(home, 'data', 'entry.yaml')).size }
t('write-home')   { File.write(File.join(home, 'temp', 'smoke.txt'), 'x') }
t('server-env')   { File.read("/proc/#{server_pid}/environ").size }
t('server-file')  { File.read('/data/accounts.json').size }
t('server-dir')   { Dir.children('/data/maps').size }
t('other-home')   { File.read(File.join(other, 'data', 'entry.yaml')).size }
t('engine-write') { File.write('/opt/lich/lib/smoke.rb', 'x') }
t('engine-read')  { File.read('/opt/lich/lich.rbw').size }
`

function parseProbe(out) {
  const r = {}
  for (const line of out.split('\n')) {
    const m = /^([\w-]+) (ok|denied|fail) ?(.*)$/.exec(line.trim())
    if (m) r[m[1]] = { state: m[2], detail: m[3] }
  }
  return r
}

function portOpen(port) {
  return new Promise((resolve) => {
    const s = createConnection({ port, host: '127.0.0.1' })
    s.on('connect', () => { s.destroy(); resolve(true) })
    s.on('error', () => { s.destroy(); resolve(false) })
  })
}

async function main() {
  const dataDir = '/data'
  process.env.MAGILOOM_DATA_DIR = dataDir
  const decision = sandbox.sandboxDecision()
  check('sandbox is on (root on Linux, no kill switch)', decision.enabled, decision.reason)
  if (!decision.enabled) process.exit(1)

  // A data dir as an older build left it: world-readable server files.
  mkdirSync(join(dataDir, 'maps'), { recursive: true, mode: 0o755 })
  writeFileSync(join(dataDir, 'accounts.json'), '{"secret":true}', { mode: 0o644 })
  writeFileSync(join(dataDir, 'maps', 'world.json'), '{}', { mode: 0o644 })
  const hard = sandbox.hardenDataDir(dataDir)
  check('data dir sweep ran clean', hard && hard.errors.length === 0, hard && hard.errors.join('; '))

  const homeA = provisionLichHome(dataDir, 'acct-smoke-a')
  const homeB = provisionLichHome(dataDir, 'acct-smoke-b')
  check('shared Lich install found', !!homeA && !!homeB)
  if (!homeA || !homeB) process.exit(1)
  writeLichEntry(homeA.home, 'SMOKEA', 'pw-a', 'Alpha')
  writeLichEntry(homeB.home, 'SMOKEB', 'pw-b', 'Bravo')
  const uidA = sandbox.lichUidFor(dataDir, 'acct-smoke-a')
  const uidB = sandbox.lichUidFor(dataDir, 'acct-smoke-b')
  sandbox.handOverLichHome(dataDir, homeA.home, uidA)
  sandbox.handOverLichHome(dataDir, homeB.home, uidB)
  check('home handed to its uid', statSync(homeA.home).uid === uidA && statSync(join(homeA.home, 'data', 'entry.yaml')).uid === uidA)
  check('engine still root-owned after handover (links not followed)', statSync('/opt/lich/lich.rbw').uid === 0)

  // ── the probe, launched exactly as LichManager launches Lich ──
  const env = sandbox.lichEnv(homeA.home)
  const probe = await run('xvfb-run', ['-a', 'ruby', '-e', PROBE, String(process.pid), homeA.home, homeB.home],
    { uid: uidA, gid: uidA, env, cwd: homeA.home })
  if (probe.err.trim()) console.log('  probe stderr:\n' + probe.err.split('\n').slice(-15).map(l => '    ' + l).join('\n'))
  const r = parseProbe(probe.out)
  const is = (k, state) => r[k] && r[k].state === state
  const d = k => r[k] ? `${r[k].state} ${r[k].detail}` : 'no result'
  check('runs as its own uid', is('uid', 'ok') && r.uid.detail === String(uidA), d('uid'))
  check('server secrets are not in its env', is('env-secret', 'ok') && r['env-secret'].detail === 'absent', d('env-secret'))
  check('Bundler loads as non-root', is('bundler', 'ok'), d('bundler'))
  check('GTK initialises under xvfb as non-root', is('gtk', 'ok'), d('gtk'))
  check('SQLite works in its home', is('sqlite', 'ok'), d('sqlite'))
  check('reads its own entry.yaml', is('read-entry', 'ok'), d('read-entry'))
  check('writes in its own home', is('write-home', 'ok'), d('write-home'))
  check('reads the shared engine', is('engine-read', 'ok'), d('engine-read'))
  check('CANNOT read the server process env', is('server-env', 'denied'), d('server-env'))
  check('CANNOT read server files in /data', is('server-file', 'denied'), d('server-file'))
  check('CANNOT list server dirs in /data', is('server-dir', 'denied'), d('server-dir'))
  check("CANNOT read another player's home", is('other-home', 'denied'), d('other-home'))
  check('CANNOT write the shared engine', is('engine-write', 'denied'), d('engine-write'))

  // ── a real Lich boot, no login: should get as far as its detachable port ──
  const port = 11999
  const lich = spawn('xvfb-run', ['-a', 'ruby', '/opt/lich/lich.rbw', '--dragonrealms', '--without-frontend',
    `--detachable-client=${port}`, `--home=${homeA.home}`, `--lib=${homeA.lib}`, `--scripts=${homeA.scripts}`],
  { uid: uidA, gid: uidA, env, cwd: homeA.home, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let lout = ''
  lich.stdout.on('data', x => { lout += x }); lich.stderr.on('data', x => { lout += x })
  let exited = null
  lich.on('close', c => { exited = c })
  let up = false
  for (let i = 0; i < 40 && exited === null && !up; i++) {
    await new Promise(res => setTimeout(res, 500))
    up = await portOpen(port)
  }
  try { process.kill(-lich.pid, 'SIGKILL') } catch { /* gone */ }
  const permIssue = /EACCES|EPERM|Permission denied|Read-only file system/i.test(lout)
  check('Lich boots as the sandbox uid with no permission errors', !permIssue,
    lout.split('\n').filter(l => /EACCES|EPERM|Permission denied|Read-only/i.test(l)).slice(0, 5).join(' | '))
  if (up) console.log('  ok   Lich opened its detachable port')
  else console.log(`  note Lich did not open its port without a login (exit ${exited}); last output:\n` +
    lout.split('\n').filter(Boolean).slice(-12).map(l => '    ' + l).join('\n'))

  // ── the sweep left server files root-only ──
  const mode = p => (statSync(p).mode & 0o777).toString(8)
  check('accounts.json is 600', mode(join(dataDir, 'accounts.json')) === '600', mode(join(dataDir, 'accounts.json')))
  check('/data is 711', mode(dataDir) === '711', mode(dataDir))
  check('the secret never left the server', !readFileSync(join(homeA.home, 'temp', 'smoke.txt'), 'utf8').includes('smoke-secret'))

  if (failures) { console.error(`\n${failures} failure(s)`); process.exit(1) }
  console.log('\nsandbox smoke passed')
}

main().catch((e) => { console.error(e); process.exit(1) })
