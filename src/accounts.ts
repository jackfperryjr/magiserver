import { randomBytes, scryptSync, timingSafeEqual } from 'crypto'
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from 'fs'
import { join, dirname } from 'path'

// ── Magiloom accounts (dormant infrastructure) ──────────────────────────────────
// Real per-user accounts, distinct from the Simutronics game account and from the
// per-device `?user=` bucket. This is the identity layer a PAID "watch mode" needs:
// a stable id that ties a persistent server-side DR session (and its push
// subscriptions) to a person, so any of their devices can attach to and watch the
// same running connection.
//
// Nothing here is exposed yet — the /auth endpoints and the gateway's account path
// are both gated behind MAGILOOM_ACCOUNTS_ENABLED (off by default). It's built and
// ready; wiring it into the client + a paywall is a later, deliberate step.
//
// Storage is plain JSON (one file, no Postgres — same call as the rest of the
// server), fine for the expected scale. Passwords are scrypt-hashed; auth tokens
// are opaque random strings persisted so they survive restarts and stay revocable.

export type AccountTier = 'free' | 'paid'

export interface Account {
  id:           string
  email:        string   // normalized (trimmed, lowercased) — also the unique key
  passwordHash: string   // "saltHex:hashHex" (scrypt)
  tier:         AccountTier
  createdAt:    number
  // Plan-change history, kept so a DOWNGRADE can be honoured gently: for a grace
  // window the previous plan's storage limits still apply, rather than the next
  // prune deleting eleven days of logs the moment a subscription lapses. See
  // lib/tiers.ts. Absent on accounts whose plan has never changed.
  prevTier?:      AccountTier
  tierChangedAt?: number
  // Set from /admin: hold this account's game sessions while no device is
  // attached (so scripted characters keep running with the app closed). This is
  // what costs server memory, so it is granted per account rather than to everyone.
  keepAlive?:     boolean
}

/** One row of /admin's account list. `viaPlan`: keep-alive comes with the account's
 *  plan (paid, or an allowlisted pro email), so the toggle can't turn it off. */
export interface AccountRow { id: string; email: string; keepAlive: boolean; viaPlan: boolean; createdAt: number }

/** Account shape safe to return over the wire (no hash). `admin` is derived from the
 *  MAGILOOM_ADMIN_EMAILS allowlist and gates the /admin metrics dashboard. */
export interface PublicAccount {
  id: string; email: string; tier: AccountTier; admin: boolean
  /** Hold sessions with no device attached: the paid plan, or granted from /admin. */
  keepAlive: boolean
  prevTier?: AccountTier; tierChangedAt?: number
}

export interface RegisterResult { ok: true; account: PublicAccount; token: string }
export interface AuthError      { ok: false; error: string }

interface Persisted {
  accounts:    Record<string, Account>   // id    → account
  emailIndex:  Record<string, string>    // email → id
  tokens:      Record<string, string>    // token → id
  // Emails allowed to create an account while signups are invite-only. Managed from
  // /admin; an email stays listed after it registers, so the list doubles as a
  // record of who was let in.
  invites:     string[]
  // People asking to be let in, from the sign-up form. Approving one moves the email
  // onto `invites`; declining just drops it.
  requests:    InviteRequest[]
}

export interface InviteRequest { email: string; note: string; at: number }

const MAX_PENDING_REQUESTS = 100
const MAX_NOTE_CHARS = 200

/** What /admin shows for the invite list: each invited email and whether it has
 *  registered yet, plus how many accounts exist in all. */
export interface InviteSummary {
  invites:  { email: string; registered: boolean }[]
  requests: InviteRequest[]
  accounts: number
}

/** Why a request wasn't filed, or 'filed'/'already' (both answered the same way to the
 *  requester, so the form can't be used to probe who has been invited). */
export type RequestOutcome = 'filed' | 'already' | 'invalid' | 'full'

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/

export class AccountStore {
  private data: Persisted = { accounts: {}, emailIndex: {}, tokens: {}, invites: [], requests: [] }
  private readonly file: string
  // Emails that are treated as 'paid' regardless of stored tier — a test/allowlist
  // override (MAGILOOM_PRO_EMAILS) so we can grant pro without a billing flow yet.
  private readonly proEmails: Set<string>
  // Emails granted admin access (the /admin metrics dashboard), via MAGILOOM_ADMIN_EMAILS.
  private readonly adminEmails: Set<string>

  constructor(dataDir: string, proEmails: string[] = [], adminEmails: string[] = []) {
    this.file = join(dataDir, 'accounts.json')
    this.proEmails   = new Set(proEmails.map(e => e.trim().toLowerCase()).filter(Boolean))
    this.adminEmails = new Set(adminEmails.map(e => e.trim().toLowerCase()).filter(Boolean))
    this.load()
  }

  // ── Persistence ──────────────────────────────────────────────────────────────
  private load(): void {
    try {
      if (existsSync(this.file)) {
        const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<Persisted>
        this.data = {
          accounts:   parsed.accounts   ?? {},
          emailIndex: parsed.emailIndex ?? {},
          tokens:     parsed.tokens     ?? {},
          invites:    parsed.invites    ?? [],
          requests:   parsed.requests   ?? [],
        }
      }
    } catch { /* start empty on a corrupt/absent file */ }
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true })
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 })
    renameSync(tmp, this.file)   // atomic-ish: never leaves a half-written accounts.json
  }

  // ── Password hashing (scrypt) ────────────────────────────────────────────────
  private hashPassword(password: string): string {
    const salt = randomBytes(16)
    const hash = scryptSync(password, salt, 64)
    return `${salt.toString('hex')}:${hash.toString('hex')}`
  }

  private verifyPassword(password: string, stored: string): boolean {
    const [saltHex, hashHex] = stored.split(':')
    if (!saltHex || !hashHex) return false
    const expected = Buffer.from(hashHex, 'hex')
    const actual   = scryptSync(password, Buffer.from(saltHex, 'hex'), expected.length)
    return actual.length === expected.length && timingSafeEqual(actual, expected)
  }

  /** Effective tier: stored 'paid', or an allowlisted email, wins. */
  private effectiveTier(a: Account): AccountTier {
    return a.tier === 'paid' || this.proEmails.has(a.email) ? 'paid' : 'free'
  }

  private toPublic(a: Account): PublicAccount {
    const tier = this.effectiveTier(a)
    // Only carry plan history when the STORED tier is in force. An allowlisted pro
    // email is already at the top plan, so surfacing a stale downgrade beside it
    // would have the client offer grace against limits nobody is subject to.
    const historic = tier === a.tier
    return {
      id: a.id, email: a.email, tier, admin: this.adminEmails.has(a.email),
      keepAlive: tier === 'paid' || !!a.keepAlive,
      ...(historic && a.prevTier ? { prevTier: a.prevTier, tierChangedAt: a.tierChangedAt } : {}),
    }
  }

  /** Is this email on the admin allowlist? (Checked before creating/claiming an
   *  admin account, so only allowlisted emails can ever reach the dashboard.) */
  isAdminEmail(email: string): boolean {
    return this.adminEmails.has(email.trim().toLowerCase())
  }

  /** Does an account already exist for this email? Lets the admin-login flow tell
   *  "wrong password" apart from "first-time claim" without leaking either. */
  hasEmail(email: string): boolean {
    return !!this.data.emailIndex[email.trim().toLowerCase()]
  }

  /** The account id for an email, for server jobs configured by email (the daily
   *  rewards run's MAGILOOM_REWARDS_USER). */
  idForEmail(email: string): string | null {
    return this.data.emailIndex[email.trim().toLowerCase()] ?? null
  }

  // ── Invites ──────────────────────────────────────────────────────────────────
  /** May this email create an account while signups are invite-only? Invited, or an
   *  admin / pro allowlisted email (those are configured by the operator already). */
  canRegister(email: string): boolean {
    const norm = email.trim().toLowerCase()
    return this.data.invites.includes(norm) || this.adminEmails.has(norm) || this.proEmails.has(norm)
  }

  /** Add an email to the invite list. Returns the error, or null when it was added
   *  (or was already there). */
  addInvite(email: string): string | null {
    const norm = email.trim().toLowerCase()
    if (!EMAIL_RE.test(norm)) return 'Enter a valid email address.'
    if (!this.data.invites.includes(norm)) { this.data.invites.push(norm); this.save() }
    return null
  }

  /** Withdraw an invite. An account already created with it is left alone. */
  removeInvite(email: string): void {
    const norm = email.trim().toLowerCase()
    const next = this.data.invites.filter(e => e !== norm)
    if (next.length !== this.data.invites.length) { this.data.invites = next; this.save() }
  }

  /** File a request to be invited. A repeat, or an email that's already invited or
   *  registered, is 'already' and changes nothing. */
  requestInvite(email: string, note: string): RequestOutcome {
    const norm = email.trim().toLowerCase()
    if (!EMAIL_RE.test(norm)) return 'invalid'
    if (this.canRegister(norm) || this.data.emailIndex[norm] ||
        this.data.requests.some(r => r.email === norm)) return 'already'
    if (this.data.requests.length >= MAX_PENDING_REQUESTS) return 'full'
    const clean = note.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, MAX_NOTE_CHARS)
    this.data.requests.push({ email: norm, note: clean, at: Date.now() })
    this.save()
    return 'filed'
  }

  /** Approve: invite the email and clear its request. */
  approveRequest(email: string): string | null {
    const norm = email.trim().toLowerCase()
    const err = this.addInvite(norm)
    if (err) return err
    this.dropRequest(norm)
    return null
  }

  declineRequest(email: string): void { this.dropRequest(email.trim().toLowerCase()) }

  private dropRequest(norm: string): void {
    const next = this.data.requests.filter(r => r.email !== norm)
    if (next.length !== this.data.requests.length) { this.data.requests = next; this.save() }
  }

  inviteSummary(): InviteSummary {
    return {
      invites:  this.data.invites.map(email => ({ email, registered: !!this.data.emailIndex[email] })),
      requests: [...this.data.requests],
      accounts: Object.keys(this.data.accounts).length,
    }
  }

  // ── Public API ───────────────────────────────────────────────────────────────
  /** Create an account and issue its first token, or return a reason it failed. */
  register(email: string, password: string): RegisterResult | AuthError {
    const norm = email.trim().toLowerCase()
    if (!EMAIL_RE.test(norm))     return { ok: false, error: 'Enter a valid email address.' }
    if (password.length < 8)      return { ok: false, error: 'Password must be at least 8 characters.' }
    if (this.data.emailIndex[norm]) return { ok: false, error: 'An account with that email already exists.' }

    const account: Account = {
      id:           randomBytes(9).toString('hex'),
      email:        norm,
      passwordHash: this.hashPassword(password),
      tier:         'free',
      createdAt:    Date.now(),
    }
    this.data.accounts[account.id] = account
    this.data.emailIndex[norm] = account.id
    const token = this.mintToken(account.id)
    this.save()
    return { ok: true, account: this.toPublic(account), token }
  }

  /** Verify credentials and issue a fresh token, or return null on any mismatch. */
  login(email: string, password: string): RegisterResult | null {
    const id = this.data.emailIndex[email.trim().toLowerCase()]
    const account = id ? this.data.accounts[id] : undefined
    if (!account) return null
    if (!this.verifyPassword(password, account.passwordHash)) return null
    const token = this.mintToken(account.id)
    this.save()
    return { ok: true, account: this.toPublic(account), token }
  }

  private mintToken(accountId: string): string {
    const token = randomBytes(32).toString('hex')
    this.data.tokens[token] = accountId
    return token
  }

  /** Resolve an auth token to its account id (or null). Does not touch disk. */
  resolveToken(token: string): string | null {
    return (token && this.data.tokens[token]) || null
  }

  /** Resolve an auth token straight to its public account. */
  accountForToken(token: string): PublicAccount | null {
    const id = this.resolveToken(token)
    const a = id ? this.data.accounts[id] : undefined
    return a ? this.toPublic(a) : null
  }

  revokeToken(token: string): void {
    if (this.data.tokens[token]) { delete this.data.tokens[token]; this.save() }
  }

  getAccount(id: string): PublicAccount | null {
    const a = this.data.accounts[id]
    return a ? this.toPublic(a) : null
  }

  /** Set an account's plan — the hook a billing webhook flips to grant watch mode.
   *  Records the previous plan and when it changed so a downgrade can be given its
   *  grace window (lib/tiers.ts) instead of taking effect the instant billing lapses.
   *  A no-op change leaves the history alone, so re-asserting the same tier can't
   *  quietly restart someone's grace clock. */
  /** Grant or withdraw keep-alive (from /admin). False for an unknown account. */
  setKeepAlive(id: string, on: boolean): boolean {
    const a = this.data.accounts[id]
    if (!a) return false
    if (!!a.keepAlive === on) return true
    if (on) a.keepAlive = true
    else delete a.keepAlive
    this.save()
    return true
  }

  /** Every account, for /admin's keep-alive list, sorted by email. */
  accountList(): AccountRow[] {
    return Object.values(this.data.accounts)
      .map(a => {
        const viaPlan = this.effectiveTier(a) === 'paid'
        return { id: a.id, email: a.email, keepAlive: viaPlan || !!a.keepAlive, viaPlan, createdAt: a.createdAt }
      })
      .sort((x, y) => x.email.localeCompare(y.email))
  }

  setTier(id: string, tier: AccountTier): boolean {
    const a = this.data.accounts[id]
    if (!a) return false
    if (a.tier === tier) return true
    a.prevTier = a.tier
    a.tierChangedAt = Date.now()
    a.tier = tier
    this.save()
    return true
  }
}
