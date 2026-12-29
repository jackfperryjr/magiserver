/* Ad-hoc e2e for invite-only signups — run: npx tsx test-invites.ts
 * Covers the AccountStore side of the gate: who may register (invited, admin and
 * pro allowlists), case/space normalization, removal, persistence across a
 * restart, and that the /admin summary reports which invites were used. */
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { AccountStore } from './src/accounts'
import { allowRequest } from './src/invite-requests'
import { adminUrl, classifyBoot } from './src/discord-notify'

let failures = 0
function check(label: string, cond: boolean): void {
  console.log(`${cond ? '  ok  ' : ' FAIL '} ${label}`)
  if (!cond) failures++
}

const dir = mkdtempSync(join(tmpdir(), 'magiloom-invites-'))
try {
  const store = new AccountStore(dir, ['pro@example.com'], ['admin@example.com'])

  check('a stranger may not register', !store.canRegister('stranger@example.com'))
  check('admin allowlist may register', store.canRegister('Admin@Example.com'))
  check('pro allowlist may register', store.canRegister('pro@example.com'))

  check('a bad email is refused', store.addInvite('not-an-email') !== null)
  check('inviting succeeds', store.addInvite('  Friend@Example.com ') === null)
  check('invited email may register, any case', store.canRegister('friend@EXAMPLE.com'))
  check('inviting twice is harmless', store.addInvite('friend@example.com') === null
    && store.inviteSummary().invites.length === 1)

  let s = store.inviteSummary()
  check('summary lists it as not yet registered', s.invites[0].email === 'friend@example.com' && !s.invites[0].registered)
  check('no accounts yet', s.accounts === 0)

  const r = store.register('friend@example.com', 'correct horse')
  check('the invited email registers', r.ok)
  s = store.inviteSummary()
  check('summary marks it registered', s.invites[0].registered && s.accounts === 1)

  // Persistence: a fresh store over the same directory sees the same list.
  const reopened = new AccountStore(dir, ['pro@example.com'], ['admin@example.com'])
  check('invites survive a restart', reopened.canRegister('friend@example.com'))

  reopened.removeInvite('FRIEND@example.com')
  check('removing withdraws the invite', !reopened.canRegister('friend@example.com'))
  check('…but the account it created still signs in', reopened.login('friend@example.com', 'correct horse') !== null)

  // Requests: filed once, answered identically for anyone already in, approve/decline.
  check('a bad email is refused', reopened.requestInvite('nope', '') === 'invalid')
  check('a request is filed', reopened.requestInvite(' New@Example.com ', 'Refia\u0007 sent me ' + 'x'.repeat(400)) === 'filed')
  const req = reopened.inviteSummary().requests
  check('it is listed once, normalized', req.length === 1 && req[0].email === 'new@example.com')
  check('the note is cleaned and capped', !req[0].note.includes('\u0007') && req[0].note.length <= 200)
  check('asking again changes nothing', reopened.requestInvite('new@example.com', 'again') === 'already'
    && reopened.inviteSummary().requests.length === 1)
  check('an admin email is already in', reopened.requestInvite('admin@example.com', '') === 'already')
  check('a registered email is already in', reopened.requestInvite('friend@example.com', '') === 'already')
  check('approving invites it', reopened.approveRequest('NEW@example.com') === null
    && reopened.canRegister('new@example.com') && reopened.inviteSummary().requests.length === 0)
  reopened.requestInvite('nah@example.com', '')
  reopened.declineRequest('nah@example.com')
  check('declining drops it without inviting', !reopened.canRegister('nah@example.com')
    && reopened.inviteSummary().requests.length === 0)

  // Pending list is bounded.
  for (let i = 0; i < 100; i++) reopened.requestInvite(`spam${i}@example.com`, '')
  check('the pending list is capped', reopened.requestInvite('one-more@example.com', '') === 'full')

  // Rate limit: five an hour per address.
  const t0 = 1_000_000
  let allowed = 0
  for (let i = 0; i < 7; i++) if (allowRequest('203.0.113.9', t0 + i)) allowed++
  check('five requests an hour per address', allowed === 5)
  check('another address is unaffected', allowRequest('203.0.113.10', t0))
  // The /admin link in the Discord message.
  delete process.env['MAGILOOM_PUBLIC_URL']; delete process.env['RAILWAY_PUBLIC_DOMAIN']
  check('no public URL known → no link', adminUrl() === '')
  process.env['RAILWAY_PUBLIC_DOMAIN'] = 'magiserver.up.railway.app'
  check('Railway domain → https link', adminUrl() === 'https://magiserver.up.railway.app/admin')
  process.env['MAGILOOM_PUBLIC_URL'] = 'https://example.com/'
  check('explicit URL wins, trailing slash trimmed', adminUrl() === 'https://example.com/admin')
  delete process.env['MAGILOOM_PUBLIC_URL']; delete process.env['RAILWAY_PUBLIC_DOMAIN']

  check('first boot', classifyBoot(null, 'abc') === 'first')
  check('new commit = deploy', classifyBoot('abc', 'def') === 'deploy')
  check('same commit = restart', classifyBoot('abc', 'abc') === 'restart')

  check('the allowance comes back after an hour', allowRequest('203.0.113.9', t0 + 60 * 60_000 + 10))

  // ── Keep-alive per account (/admin) ─────────────────────────────────────────
  {
    const ka = new AccountStore(join(dir, 'ka'), ['pro@example.com'], ['admin@example.com'])
    const a = ka.register('admin@example.com', 'password123')
    const p = ka.register('pro@example.com', 'password123')
    if (!a.ok || !p.ok) throw new Error('register failed')
    check('keep-alive starts off', a.account.keepAlive === false)
    check('a pro allowlisted email has it through its plan', p.account.keepAlive === true)
    check('turning it on', ka.setKeepAlive(a.account.id, true) && ka.getAccount(a.account.id)?.keepAlive === true)
    check('the token carries it too', ka.accountForToken(a.token)?.keepAlive === true)
    const rows = ka.accountList()
    check('list sorted by email, plan flagged', rows.map(r => r.email).join() === 'admin@example.com,pro@example.com'
      && rows[1]!.viaPlan && !rows[0]!.viaPlan)
    check('the plan can not be switched off', ka.setKeepAlive(p.account.id, false) && ka.getAccount(p.account.id)?.keepAlive === true)
    check('unknown account refused', !ka.setKeepAlive('nope', true))
    const again = new AccountStore(join(dir, 'ka'), ['pro@example.com'], ['admin@example.com'])
    check('keep-alive survives a restart', again.getAccount(a.account.id)?.keepAlive === true)
    check('turning it off', again.setKeepAlive(a.account.id, false) && again.getAccount(a.account.id)?.keepAlive === false)
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}

if (failures) { console.error(`\n${failures} check(s) failed`); process.exit(1) }
console.log('\nall invite checks passed')
