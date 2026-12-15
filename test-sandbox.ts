/* Ad-hoc e2e for the Lich sandbox + security watch — run: npx tsx test-sandbox.ts
 * Covers: the env allowlist (no server secrets reach Lich), uid allocation, the kill
 * switch, symlink-escape refusal on every server path into a Lich home, the data-dir
 * mode sweep (Linux only), auth-failure / crash-loop alert thresholds, and the
 * orphan sweep's report-then-kill decision. */
import {
  mkdtempSync, rmSync, mkdirSync, writeFileSync, symlinkSync, readFileSync, existsSync, statSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  lichEnv, lichUidFor, lichUidCount, LICH_UID_BASE, sandboxDecision, _resetSandboxDecision,
  realInside, writeInside, applyDataDirModes,
} from './src/lib/lich-sandbox'
import {
  recordAuthFailure, recordLichFailure, judgeOrphans, _setNotifier, _resetSecurityWatch, securityStatus,
} from './src/security-watch'
import { readFile, writeFile } from './src/lich-files'
import { readLichLog } from './src/lib/lich-log-store'
import { ensureUserScriptsDir, writeLichEntry, userLichHome } from './src/lich-home'

let failures = 0
function check(label: string, cond: boolean): void {
  console.log(`${cond ? '  ok  ' : ' FAIL '} ${label}`)
  if (!cond) failures++
}
function throws(fn: () => unknown): boolean { try { fn(); return false } catch { return true } }

/** A directory link that works on Windows without admin rights too. */
function linkDir(target: string, at: string): boolean {
  try { symlinkSync(target, at, 'junction'); return true } catch { return false }
}

const dir = mkdtempSync(join(tmpdir(), 'magiloom-sandbox-'))
try {
  // ── env ──
  const env = lichEnv('/data/users/u1/lich', {
    PATH: '/usr/bin', GEM_HOME: '/usr/local/bundle', BUNDLE_GEMFILE: '/opt/lich/Gemfile',
    LANG: 'C.UTF-8', RUBY_VERSION: '4.0.0', LC_ALL: 'C',
    MAGILOOM_ADMIN_TOKEN: 'secret', MAGILOOM_DISCORD_WEBHOOK: 'https://x', RAILWAY_TOKEN: 't',
    GITHUB_APP_PRIVATE_KEY: 'k', HOME: '/root', VAPID_PRIVATE_KEY: 'v',
  })
  check('env keeps PATH / Ruby / Bundler / locale', env['PATH'] === '/usr/bin' && env['GEM_HOME'] === '/usr/local/bundle'
    && env['BUNDLE_GEMFILE'] === '/opt/lich/Gemfile' && env['RUBY_VERSION'] === '4.0.0' && env['LC_ALL'] === 'C' && env['LANG'] === 'C.UTF-8')
  check('env drops every server secret', !('MAGILOOM_ADMIN_TOKEN' in env) && !('MAGILOOM_DISCORD_WEBHOOK' in env)
    && !('RAILWAY_TOKEN' in env) && !('GITHUB_APP_PRIVATE_KEY' in env) && !('VAPID_PRIVATE_KEY' in env))
  check('env HOME is the Lich home', env['HOME'] === '/data/users/u1/lich' && env['USER'] === 'lich')

  // ── kill switch ──
  const prev = process.env['MAGILOOM_LICH_ISOLATION']
  process.env['MAGILOOM_LICH_ISOLATION'] = 'off'; _resetSandboxDecision()
  check('MAGILOOM_LICH_ISOLATION=off disables the sandbox', !sandboxDecision().enabled && /MAGILOOM_LICH_ISOLATION/.test(sandboxDecision().reason))
  if (prev === undefined) delete process.env['MAGILOOM_LICH_ISOLATION']; else process.env['MAGILOOM_LICH_ISOLATION'] = prev
  _resetSandboxDecision()
  if (process.platform !== 'linux' || process.getuid?.() !== 0) {
    check('not root on Linux → sandbox off (never half-on)', !sandboxDecision().enabled)
  }

  // ── uids ──
  const data = join(dir, 'data')
  const a = lichUidFor(data, 'acct-a'), b = lichUidFor(data, 'acct-b')
  check('first uid is the base', a === LICH_UID_BASE)
  check('uids are unique per account', a !== b)
  check('uid is stable for an account', lichUidFor(data, 'acct-a') === a)
  check('uids persist (re-read from disk)', JSON.parse(readFileSync(join(data, 'lich-uids.json'), 'utf8')).users['acct-b'] === b)
  check('uid count', lichUidCount(data) === 2)

  // ── a brand-new account (no home yet) must provision cleanly ──
  check('fresh account: scripts dir is created', !throws(() => ensureUserScriptsDir(data, 'acct-new'))
    && existsSync(join(userLichHome(data, 'acct-new'), 'scripts', 'profiles')))
  check('fresh account: entry.yaml is written', !throws(() => writeLichEntry(userLichHome(data, 'acct-new'), 'acct', 'pw', 'Char'))
    && existsSync(join(userLichHome(data, 'acct-new'), 'data', 'entry.yaml')))

  // ── symlink escapes ──
  const home = join(data, 'users', 'acct-a', 'lich')
  const outside = join(dir, 'outside')
  mkdirSync(join(home, 'scripts', 'custom'), { recursive: true })
  mkdirSync(join(home, 'logs'), { recursive: true })
  mkdirSync(outside, { recursive: true })
  writeFileSync(join(outside, 'accounts.json'), 'SECRET')

  check('a plain path inside the home is inside', realInside(home, join(home, 'scripts', 'custom', 'x.lic')))
  check('a not-yet-existing path inside is inside', realInside(home, join(home, 'new', 'deep', 'file')))
  check('../ out of the home is outside', !realInside(home, join(home, '..', '..', 'x')))

  // profiles/ swapped for a link to a server directory
  if (linkDir(outside, join(home, 'scripts', 'profiles'))) {
    check('realInside sees through a planted dir link', !realInside(home, join(home, 'scripts', 'profiles', 'accounts.json')))
    check('lich-files readFile refuses to read through it', throws(() => readFile(join(home, 'scripts'), 'profiles/accounts.json')))
    check('lich-files writeFile refuses to write through it', throws(() => writeFile(join(home, 'scripts'), 'profiles/accounts.json', 'pwned')))
    check('…and the server file is untouched', readFileSync(join(outside, 'accounts.json'), 'utf8') === 'SECRET')
    check('writeInside refuses a target behind the link', throws(() => writeInside(home, join(home, 'scripts', 'profiles', 'accounts.json'), 'x')))
  } else {
    console.log('  skip  dir-link escapes (cannot create links here)')
  }
  check('lich-files still writes a real profile', !throws(() => writeFile(join(home, 'scripts'), 'custom/mine.lic', 'echo 1'))
    && readFileSync(join(home, 'scripts', 'custom', 'mine.lic'), 'utf8') === 'echo 1')

  // logs/DR-x swapped for a link to another player's logs
  const victim = join(dir, 'victim-logs')
  mkdirSync(join(victim, '2026', '12'), { recursive: true })
  writeFileSync(join(victim, '2026', '12', '2026-12-01_10-00-00.xml'), 'THEIR LOG')
  if (linkDir(victim, join(home, 'logs', 'DR-Victim'))) {
    check('readLichLog refuses a log behind a planted link',
      throws(() => readLichLog(home, 'DR-Victim/2026/12/2026-12-01_10-00-00.xml')))
  } else {
    console.log('  skip  log-link escape (cannot create links here)')
  }

  // a file-level symlink at the target name is replaced, not written through
  let fileLink = false
  try { symlinkSync(join(outside, 'accounts.json'), join(home, 'scripts', 'custom', 'entry.yaml'), 'file'); fileLink = true } catch { /* needs privilege on Windows */ }
  if (fileLink) {
    writeInside(home, join(home, 'scripts', 'custom', 'entry.yaml'), 'mine')
    check('writeInside replaces a file link instead of writing through it',
      readFileSync(join(outside, 'accounts.json'), 'utf8') === 'SECRET'
      && readFileSync(join(home, 'scripts', 'custom', 'entry.yaml'), 'utf8') === 'mine')
  } else {
    console.log('  skip  file-link replacement (cannot create file links here)')
  }

  // ── data-dir modes (POSIX only) ──
  if (process.platform !== 'win32') {
    writeFileSync(join(data, 'accounts.json'), '{}', { mode: 0o644 })
    mkdirSync(join(data, 'maps'), { recursive: true, mode: 0o755 })
    writeFileSync(join(data, 'users', 'acct-a', 'settings.json'), '{}', { mode: 0o644 })
    const r = applyDataDirModes(data)
    const mode = (p: string) => statSync(p).mode & 0o777
    check('sweep: no errors', r.errors.length === 0)
    check('sweep: DATA_DIR, users, users/<id> are traverse-only',
      mode(data) === 0o711 && mode(join(data, 'users')) === 0o711 && mode(join(data, 'users', 'acct-a')) === 0o711)
    check('sweep: server files lose group/other', mode(join(data, 'accounts.json')) === 0o600
      && mode(join(data, 'users', 'acct-a', 'settings.json')) === 0o600)
    check('sweep: server dirs are 0700', mode(join(data, 'maps')) === 0o700)
    check('sweep: the Lich home is closed to 0700', mode(home) === 0o700)
    check('sweep: second run changes nothing', applyDataDirModes(data).changed === 0)
  } else {
    console.log('  skip  data-dir mode sweep (Windows has no POSIX modes)')
  }

  // ── auth-failure alerts ──
  const sent: string[] = []
  _setNotifier(m => sent.push(m))
  _resetSecurityWatch()
  const t0 = 1_000_000_000
  for (let i = 0; i < 4; i++) recordAuthFailure('admin', '1.2.3.4', t0 + i)
  check('4 bad admin attempts: no alert yet', sent.length === 0)
  recordAuthFailure('admin', '1.2.3.4', t0 + 5)
  check('5th bad admin attempt from one address alerts', sent.length === 1 && /1\.2\.3\.4/.test(sent[0]!))
  for (let i = 0; i < 10; i++) recordAuthFailure('admin', '1.2.3.4', t0 + 10 + i)
  check('a sustained attack does not flood', sent.length === 1)
  for (let i = 0; i < 5; i++) recordAuthFailure('admin', '1.2.3.4', t0 + 61 * 60_000 + i)
  check('alerts again after the hour cooldown', sent.length === 2)
  for (let i = 0; i < 19; i++) recordAuthFailure('login', '5.6.7.8', t0 + i)
  check('19 bad sign-ins: no alert', sent.length === 2)
  recordAuthFailure('login', '5.6.7.8', t0 + 20)
  check('20th bad sign-in alerts', sent.length === 3)
  _resetSecurityWatch(); sent.length = 0
  for (let i = 0; i < 100; i++) recordAuthFailure('login', `10.0.${i >> 8}.${i & 255}`, t0 + i)
  check('100 bad sign-ins spread across addresses alert once (global)', sent.length === 1 && /several addresses/.test(sent[0]!))
  for (let i = 0; i < 4; i++) recordAuthFailure('admin', '9.9.9.9', t0 + i * 20 * 60_000)
  check('slow attempts outside the window never alert', sent.length === 1)

  // ── crash loop ──
  _resetSecurityWatch(); sent.length = 0
  recordLichFailure('acct-a', 'exited with code 1', t0)
  recordLichFailure('acct-a', 'exited with code 1', t0 + 1000)
  check('two Lich failures: quiet', sent.length === 0)
  recordLichFailure('acct-a', 'exited with code 1', t0 + 2000)
  check('third Lich failure in 10 min alerts', sent.length === 1 && /acct-a/.test(sent[0]!))
  check('/admin lists the alert', (securityStatus().events as { kind: string }[]).some(e => e.kind === 'lich'))

  // ── orphan judgement ──
  const procs = [
    { pid: 10, uid: 0, name: 'node' },
    { pid: 11, uid: LICH_UID_BASE, name: 'ruby' },        // live session
    { pid: 12, uid: LICH_UID_BASE + 1, name: 'ruby' },    // no session
  ]
  const live = new Set([LICH_UID_BASE])
  const first = judgeOrphans(procs, live, new Set())
  check('root and live-session processes are never orphans', !first.fresh.some(p => p.pid === 10 || p.pid === 11))
  check('a sandbox uid with no session is reported first, not killed', first.fresh.length === 1 && first.fresh[0]!.pid === 12 && first.kill.length === 0)
  const second = judgeOrphans(procs, live, first.suspects)
  check('still there next sweep → killed', second.kill.length === 1 && second.kill[0]!.pid === 12)
  const gone = judgeOrphans(procs.slice(0, 2), live, first.suspects)
  check('gone by the next sweep → nothing to kill', gone.kill.length === 0 && gone.fresh.length === 0)
  const relaunched = judgeOrphans(procs, new Set([LICH_UID_BASE, LICH_UID_BASE + 1]), first.suspects)
  check('the account relaunched Lich → not killed', relaunched.kill.length === 0)

  check('outside dir untouched at the end', existsSync(join(outside, 'accounts.json')))
} finally {
  rmSync(dir, { recursive: true, force: true })
}

if (failures) { console.error(`\n${failures} failure(s)`); process.exit(1) }
console.log('\nall sandbox checks passed')
