import { createServer } from 'http'
import { MapStore } from './lib/map-store'
import { UserRegistry } from './user-context'
import { timingSafeEqual } from 'crypto'
import { PortAllocator } from './port-allocator'
import { MessageHub } from './message-hub'
import { attachGateway, type GatewayHandle } from './gateway'
import { ADMIN_HTML } from './admin-page'
import type { ServerContext } from './session'
import { AccountStore } from './accounts'
import { LogStore } from './lib/log-store'
import { listLichLogs, readLichLog } from './lib/lich-log-store'
import { pruneAllUsers } from './lib/lich-log-prune'
import { effectiveLimits, resolveRetentionDays } from './lib/tiers'
import { diskSnapshot, invalidateDiskCache, volumeUsage } from './lib/disk-usage'
import { userLichHome } from './lich-home'
import { exportUserLichData } from './lib/user-export'
import { handleProfileSyncPush } from './profile-sync-route'
import {
  initPush, isPushReady, vapidPublicKey, addSubscription, removeSubscription,
} from './push'
import { startRewardsCron, stopRewardsCron, rewardsStatus, triggerRewardsNow } from './rewards-cron'
import { readFileSync } from 'fs'
import { join } from 'path'
import {
  startLichUpdateCron, stopLichUpdateCron, lichUpdateStatus, maintenanceNotice,
  setLichUpdateHold, triggerLichCheckNow,
} from './lich-update-cron'
import { clientIp, allowRequest, notifyInviteRequest } from './invite-requests'
import { announceBoot, checkDisk } from './discord-notify'
import { hardenDataDir, lichUidCount, liveLichProcessCount } from './lib/lich-sandbox'
import {
  startSecurityWatch, stopSecurityWatch, recordAuthFailure, reportSecurityProblem, securityStatus,
} from './security-watch'

// ── Headless L4NT3RN server ────────────────────────────────────────────────────
// The desktop app's src/main/index.ts, minus Electron. It hosts the game
// connection + Lich + script engine per client over a WebSocket, so a PWA (or the
// desktop app in "remote" mode) can drive DragonRealms without a local install.

const PORT = Number(process.env['PORT'] ?? 8787)   // Railway sets PORT for you
const DATA_DIR = process.env['MAGILOOM_DATA_DIR'] ?? `${process.cwd()}/data`

// Lich sandbox (lib/lich-sandbox.ts): umask 077 and a sweep that makes the server's
// own files root-only, so a player's sandboxed Lich can reach its home and nothing
// else. BEFORE any store below opens a file. No-op with MAGILOOM_LICH_ISOLATION=off.
const harden = hardenDataDir(DATA_DIR)
if (harden?.errors.length) {
  console.error('[sandbox] data dir sweep errors:', harden.errors)
  reportSecurityProblem(`Data dir lockdown hit ${harden.errors.length} error(s), first: ${harden.errors[0]!.slice(0, 200)}`)
}
startSecurityWatch()

// Per-user isolation: each user gets their own settings/broadcast/log under
// DATA_DIR/users/<id>/ (see user-context.ts). The world map is a single shared DB,
// and Lich ports come from a server-wide pool.
const users = new UserRegistry(DATA_DIR)
const map   = new MapStore(DATA_DIR)
const ports = new PortAllocator()
// Server-global messaging: in-memory presence + per-character JSON threads/contacts.
// Identity is the authenticated character name (see message-hub.ts / message-store.ts).
const hub   = new MessageHub(DATA_DIR)
const server: ServerContext = { map, ports, hub, dataDir: DATA_DIR, get accounts() { return ACCOUNTS_ENABLED ? accounts : null } }

// Accounts (paid "watch mode" identity) are built but DORMANT: the /auth endpoints
// and the gateway's account-keyed sessions only activate with this flag on. Off by
// default, so nothing here is exposed until we deliberately ship + gate the feature.
const ACCOUNTS_ENABLED = process.env['MAGILOOM_ACCOUNTS_ENABLED'] === '1'
// Signups are invite-only unless this is set: /auth/register only accepts emails on
// the invite list (managed from /admin) or the admin/pro allowlists. Existing
// accounts sign in as before either way.
const OPEN_SIGNUPS = process.env['MAGILOOM_OPEN_SIGNUPS'] === '1'
// Admin metrics dashboard (/admin + /admin/stats). Gated two ways, both off by
// default so the whole surface 404s until one is configured:
//   • MAGILOOM_ADMIN_EMAILS — the preferred gate: sign in with a L4NT3RN account
//     whose email is allowlisted (claim-on-first-login sets the password). Uses the
//     AccountStore directly, independent of the public MAGILOOM_ACCOUNTS_ENABLED flag.
//   • MAGILOOM_ADMIN_TOKEN — an optional shared-secret break-glass, still accepted.
// The public /stats aggregate (counts only, no names) is always on regardless.
const ADMIN_TOKEN = process.env['MAGILOOM_ADMIN_TOKEN'] ?? ''
const ADMIN_EMAILS = (process.env['MAGILOOM_ADMIN_EMAILS'] ?? '').split(',')
const ADMIN_ENABLED = !!ADMIN_TOKEN || ADMIN_EMAILS.some(e => e.trim())
function safeEq(a: string, b: string): boolean {
  const ab = Buffer.from(a), bb = Buffer.from(b)
  return ab.length === bb.length && timingSafeEqual(ab, bb)
}
// Assigned once the gateway is attached (below); the request handler closes over it.
let gateway: GatewayHandle | null = null
// Allowlist of emails granted the paid tier without billing — for testing pro
// features. e.g. MAGILOOM_PRO_EMAILS="me@example.com,teammate@example.com".
const PRO_EMAILS = (process.env['MAGILOOM_PRO_EMAILS'] ?? '').split(',')
const accounts = new AccountStore(DATA_DIR, PRO_EMAILS, ADMIN_EMAILS)

initPush(DATA_DIR)

// Daily rewards at 03:00 Central: store reward, every character's login reward, and
// an inventory/vault stock-take filed in the account inventory. Off unless
// MAGILOOM_REWARDS_ENABLED=1 (see rewards-cron.ts). Started once the gateway exists,
// below, because it asks the gateway who is connected.

// Scheduled merges: Lich release check at 10:00 Central; Lich bumps and
// `scheduled-merge` feature PRs (here and paired Lantern PRs) merge at the next 02:00
// at least six hours on, announced to clients via /maintenance. Off unless
// MAGILOOM_LICH_UPDATE_ENABLED=1 and the GitHub App can reach the repos.
startLichUpdateCron(DATA_DIR)

/** An admin-allowlisted account token, or the break-glass admin token. */
function isAdminBearer(req: import('http').IncomingMessage): boolean {
  const provided = (req.headers['authorization'] ?? '').replace(/^Bearer\s+/i, '')
  if (!provided) return false
  if (ADMIN_TOKEN && safeEq(provided, ADMIN_TOKEN)) return true
  const acct = accounts.accountForToken(provided)
  return !!acct && acct.admin
}

// ── CORS ────────────────────────────────────────────────────────────────────────
// MAGILOOM_ALLOW_ORIGIN takes a COMMA-SEPARATED list, e.g.
//   https://l4nt3rn.app,http://localhost:5180,http://localhost:5181
// and the matching origin is echoed back. A single fixed value used to be sent to
// every caller, which meant the deployed site worked and nothing else did: running
// the web app or the tools site against the real server from a dev port failed at
// the browser, before any of our code ran, and surfaced only as "couldn't reach the
// server" — a confusing way to say "the server answered and the browser threw it
// away". Unset still means '*' (open), for a local server with no origin to protect.
//
// Only the /auth, /push and /logs REST endpoints are affected; the game gateway is a
// WebSocket and isn't subject to CORS at all, which is why this never broke play.
const ALLOWED_ORIGINS = (process.env['MAGILOOM_ALLOW_ORIGIN'] ?? '*')
  .split(',').map(s => s.trim()).filter(Boolean)
const ALLOW_ANY_ORIGIN = ALLOWED_ORIGINS.includes('*')

function corsFor(origin: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  }
  if (ALLOW_ANY_ORIGIN) {
    headers['Access-Control-Allow-Origin'] = '*'
  } else if (origin && ALLOWED_ORIGINS.includes(origin)) {
    headers['Access-Control-Allow-Origin'] = origin
    // The response now differs by request origin, so it must not be cached as if it
    // didn't — otherwise one origin's answer gets served to another.
    headers['Vary'] = 'Origin'
  } else {
    // No ACAO header at all: the browser blocks it, which is the point. Still send
    // Vary so a proxy doesn't cache this refusal for an origin that IS allowed.
    headers['Vary'] = 'Origin'
  }
  return headers
}

// Read once at boot from assets/ (next to src/ and dist/). A missing file just means
// no icon, never a failed boot.
const ICONS: Record<string, { type: string; body: Buffer }> = {}
for (const [path, type] of [
  ['favicon.ico', 'image/x-icon'], ['favicon-32x32.png', 'image/png'],
  ['favicon-16x16.png', 'image/png'], ['apple-touch-icon.png', 'image/png'],
] as const) {
  try { ICONS['/' + path] = { type, body: readFileSync(join(__dirname, '..', 'assets', path)) } }
  catch { /* optional */ }
}

// ── HTTP: health + push endpoints ────────────────────────────────────────────
const httpServer = createServer((req, res) => {
  const url = new URL(req.url ?? '', 'http://localhost')
  const cors = corsFor(req.headers.origin)
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return }

  // Lantern's icon, for /admin's tab (the page links these; browsers also ask for
  // /favicon.ico on their own).
  const icon = ICONS[url.pathname]
  if (icon && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': icon.type, 'Cache-Control': 'public, max-age=86400' })
    res.end(icon.body)
    return
  }

  if (url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json', ...cors })
    res.end(JSON.stringify({ ok: true, push: isPushReady(), lichPortsInUse: ports.inUse }))
    return
  }

  if (url.pathname === '/push/vapid' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json', ...cors })
    res.end(JSON.stringify({ publicKey: vapidPublicKey() }))
    return
  }

  // Body: { userId, subscription }. userId scopes the push to that user's devices.
  if (url.pathname === '/push/subscribe' && req.method === 'POST') {
    readJson(req).then((body) => {
      const { userId, subscription } = body as { userId?: string; subscription: never }
      addSubscription(userId ?? 'default', subscription)
      res.writeHead(201, cors); res.end()
    }).catch(() => { res.writeHead(400, cors); res.end() })
    return
  }

  if (url.pathname === '/push/unsubscribe' && req.method === 'POST') {
    readJson(req).then((body) => {
      removeSubscription((body as { endpoint: string }).endpoint)
      res.writeHead(200, cors); res.end()
    }).catch(() => { res.writeHead(400, cors); res.end() })
    return
  }

  // ── Public live stats — aggregate counts only, NO character names ──────────────
  // Drives the "N adventurers online" indicator on the l4nt3rn.app landing page.
  // Safe to expose: it reveals nothing about who is connected, only how many.
  if (url.pathname === '/stats' && req.method === 'GET') {
    const snap = gateway?.snapshot()
    res.writeHead(200, { 'Content-Type': 'application/json', ...cors })
    res.end(JSON.stringify({
      ok: true,
      online:      snap?.online ?? 0,
      playing:     snap?.playing ?? 0,
      connections: snap?.connections ?? 0,
    }))
    return
  }

  // ── Scheduled maintenance (the web app's restart banner) ───────────────────────
  // Public: a pending Lich update restarts the server, and every player should see
  // when. Signed in as an admin the answer also covers a HELD update (so the banner
  // can offer Resume) and says the caller may hold it.
  if (url.pathname === '/maintenance' && req.method === 'GET') {
    const admin = isAdminBearer(req)
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors })
    res.end(JSON.stringify({ ok: true, now: Date.now(), notice: maintenanceNotice(admin), canHold: admin }))
    return
  }
  // Body: { hold: boolean }. Toggles the `hold` label on the bump PR.
  if (url.pathname === '/maintenance/hold' && req.method === 'POST') {
    const json = (code: number, body: unknown) => {
      res.writeHead(code, { 'Content-Type': 'application/json', ...cors }); res.end(JSON.stringify(body))
    }
    if (!isAdminBearer(req)) { recordAuthFailure('admin', clientIp(req)); json(401, { ok: false, error: 'Unauthorized' }); return }
    readJson(req)
      .then(b => { const { hold, target } = b as { hold?: unknown; target?: unknown }; return setLichUpdateHold(hold === true, typeof target === 'string' ? target : undefined) })
      .then(r => json(r.ok ? 200 : 409, r))
      .catch(() => json(400, { ok: false, error: 'Bad request.' }))
    return
  }

  // ── Admin metrics dashboard (off unless a gate is configured — see ADMIN_ENABLED) ─
  // /admin serves the viewer page; /admin/login authenticates a L4NT3RN account on
  // the admin allowlist; /admin/stats is the gated data feed (which DOES include
  // character names — for the operator's eyes only).
  if (url.pathname === '/admin' || url.pathname === '/admin/login' ||
      url.pathname === '/admin/stats' || url.pathname === '/admin/prune' ||
      url.pathname === '/admin/rewards' || url.pathname === '/admin/lich-check' ||
      url.pathname === '/admin/invites' || url.pathname === '/admin/keepalive') {
    if (!ADMIN_ENABLED) { res.writeHead(404, cors); res.end(); return }
    const json = (code: number, body: unknown) => {
      res.writeHead(code, { 'Content-Type': 'application/json', ...cors }); res.end(JSON.stringify(body))
    }
    // Is the caller authorized? Either the shared break-glass token, or an auth token
    // belonging to an admin-allowlisted account.
    const bearer = (req.headers['authorization'] ?? '').replace(/^Bearer\s+/i, '')
    const authorized = (): boolean => {
      const provided = url.searchParams.get('key') || bearer
      if (!provided) return false
      if (ADMIN_TOKEN && safeEq(provided, ADMIN_TOKEN)) return true
      const acct = accounts.accountForToken(provided)
      return !!acct && acct.admin
    }
    // Every refusal below counts toward the admin brute-force alert (security-watch.ts).
    const deny = () => { recordAuthFailure('admin', clientIp(req)); json(401, { ok: false, error: 'Unauthorized' }) }

    if (url.pathname === '/admin' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...cors })
      res.end(ADMIN_HTML)
      return
    }

    // Sign in with a L4NT3RN account. Only allowlisted emails may reach this, and an
    // allowlisted email with no account yet CLAIMS it here (first password wins), so
    // the operator never needs a separate registration step.
    if (url.pathname === '/admin/login' && req.method === 'POST') {
      readJson(req).then((b) => {
        const { email, password } = b as { email?: string; password?: string }
        const norm = (email ?? '').trim().toLowerCase()
        if (!accounts.isAdminEmail(norm)) {
          recordAuthFailure('admin', clientIp(req))
          json(403, { ok: false, error: 'This email is not an authorized admin.' }); return
        }
        if (accounts.hasEmail(norm)) {
          const r = accounts.login(norm, password ?? '')
          if (r) json(200, { ok: true, token: r.token, account: r.account })
          else { recordAuthFailure('admin', clientIp(req)); json(401, { ok: false, error: 'Incorrect password.' }) }
        } else {
          const r = accounts.register(norm, password ?? '')   // claim on first login
          if (r.ok) json(201, { ok: true, token: r.token, account: r.account })
          else      json(400, r)                               // e.g. password too short
        }
      }).catch(() => json(400, { ok: false, error: 'Bad request.' }))
      return
    }

    // Run the pruner now, rather than waiting for the 6-hourly timer or a redeploy.
    // POST because it deletes; same admin gate as the stats feed.
    if (url.pathname === '/admin/prune' && req.method === 'POST') {
      if (!authorized()) { deny(); return }
      const r = pruneAllUsers(DATA_DIR, budgetForUser)
      invalidateDiskCache()
      json(200, { ok: true, ...r })
      return
    }

    // Run the daily rewards now instead of waiting for tomorrow's 03:00 — the way to
    // prove the setup (saved passwords, the user, the game code) before a morning
    // depends on it. Answers when the run starts; the card polls for the outcome.
    if (url.pathname === '/admin/rewards' && req.method === 'POST') {
      if (!authorized()) { deny(); return }
      const r = triggerRewardsNow()
      json(r.ok ? 200 : 409, r)
      return
    }

    // Invite list: { email, action: 'add' | 'remove' | 'approve' | 'decline' } — the
    // last two act on a pending request. Answers with the updated list.
    if (url.pathname === '/admin/invites' && req.method === 'POST') {
      if (!authorized()) { deny(); return }
      readJson(req).then((b) => {
        const { email, action } = b as { email?: string; action?: string }
        if (action === 'remove') accounts.removeInvite(email ?? '')
        else if (action === 'decline') accounts.declineRequest(email ?? '')
        else if (action === 'add' || action === 'approve') {
          const err = action === 'add' ? accounts.addInvite(email ?? '') : accounts.approveRequest(email ?? '')
          if (err) { json(400, { ok: false, error: err }); return }
        } else { json(400, { ok: false, error: 'Unknown action.' }); return }
        json(200, { ok: true, inviteOnly: !OPEN_SIGNUPS, ...accounts.inviteSummary() })
      }).catch(() => json(400, { ok: false, error: 'Bad request.' }))
      return
    }

    // Keep-alive per account: { id, on }. Held sessions cost memory, so this is the
    // operator's lever on the server bill. Applies to the account's live sessions at
    // once; answers with the updated list.
    if (url.pathname === '/admin/keepalive' && req.method === 'POST') {
      if (!authorized()) { deny(); return }
      readJson(req).then((b) => {
        const { id, on } = b as { id?: string; on?: boolean }
        if (!id || typeof on !== 'boolean' || !accounts.setKeepAlive(id, on)) { json(400, { ok: false, error: 'Unknown account.' }); return }
        const acct = accounts.getAccount(id)
        if (acct) gateway?.setKeepAlive(`acct-${id}`, acct.keepAlive)
        json(200, { ok: true, accounts: accounts.accountList() })
      }).catch(() => json(400, { ok: false, error: 'Bad request.' }))
      return
    }

    // Run the Lich release check now instead of at 10:00.
    if (url.pathname === '/admin/lich-check' && req.method === 'POST') {
      if (!authorized()) { deny(); return }
      triggerLichCheckNow().then(r => json(r.ok ? 200 : 502, r))
      return
    }

    if (url.pathname === '/admin/stats' && req.method === 'GET') {
      if (!authorized()) { deny(); return }
      const snap = gateway?.snapshot()
        ?? { online: 0, playing: 0, connections: 0, totalSessions: 0, sessions: [] }
      json(200, {
        ok: true,
        now:            Date.now(),
        uptimeSec:      process.uptime(),
        lichPortsInUse: ports.inUse,
        push:           isPushReady(),
        // Volume headroom + what Lich logs are costing. The log walk behind this is
        // cached (see disk-usage.ts) because /admin polls every few seconds.
        disk:           diskSnapshot(DATA_DIR),
        // The daily rewards run: schedule, progress, and last run's per-character results.
        rewards:        rewardsStatus(),
        // The Lich bump schedule: pending PR + merge time, last check/merge dispatch.
        lichUpdate:     lichUpdateStatus(),
        // Who may sign up, and which invites have been used.
        invites:        { inviteOnly: !OPEN_SIGNUPS, ...accounts.inviteSummary() },
        // Every account and whether its sessions are held with no device attached.
        accounts:       accounts.accountList(),
        // Lich sandbox state + recent security events (security-watch.ts).
        security:       securityStatus({ sandboxedAccounts: lichUidCount(DATA_DIR), sandboxedLich: liveLichProcessCount() }),
        ...snap,
      })
      return
    }
    res.writeHead(405, cors); res.end()
    return
  }

  // ── GitHub → profiles sync (per-account sync token; see profile-sync-route.ts) ──
  if (ACCOUNTS_ENABLED && url.pathname === '/sync/profiles') {
    handleProfileSyncPush(req, res, { users, accounts, dataDir: DATA_DIR }).catch(() => {
      if (!res.headersSent) { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end('{"ok":false,"error":"Server error."}') }
    })
    return
  }

  // ── Accounts (dormant unless MAGILOOM_ACCOUNTS_ENABLED=1) ──────────────────────
  // Registered only when the flag is on, so the feature is genuinely unexposed by
  // default — the routes 404 like any unknown path until we turn accounts on.
  if (ACCOUNTS_ENABLED && url.pathname.startsWith('/auth/')) {
    const json = (code: number, body: unknown) => {
      res.writeHead(code, { 'Content-Type': 'application/json', ...cors }); res.end(JSON.stringify(body))
    }
    // Lets the sign-up form say up front that it's invite-only.
    if (url.pathname === '/auth/signup-status' && req.method === 'GET') {
      json(200, { ok: true, inviteOnly: !OPEN_SIGNUPS })
      return
    }
    // Ask to be invited. Answered the same way whether the request was filed or the
    // email was already invited/registered/pending, so it can't reveal who's in.
    // `website` is a honeypot: real forms leave it empty, naive bots fill it.
    if (url.pathname === '/auth/request-invite' && req.method === 'POST') {
      if (!allowRequest(clientIp(req))) { json(429, { ok: false, error: 'Too many requests. Try again later.' }); return }
      readJson(req).then((b) => {
        const { email, note, website } = b as { email?: string; note?: string; website?: string }
        if (website) { json(200, { ok: true }); return }
        const r = accounts.requestInvite(email ?? '', note ?? '')
        if (r === 'invalid') { json(400, { ok: false, error: 'Enter a valid email address.' }); return }
        if (r === 'full')    { json(503, { ok: false, error: 'Requests are closed for now. Try again later.' }); return }
        if (r === 'filed') notifyInviteRequest((email ?? '').trim().toLowerCase(), (note ?? '').trim().slice(0, 200))
        json(200, { ok: true })
      }).catch(() => json(400, { ok: false, error: 'Bad request.' }))
      return
    }
    if (url.pathname === '/auth/register' && req.method === 'POST') {
      readJson(req).then((b) => {
        const { email, password } = b as { email?: string; password?: string }
        if (!OPEN_SIGNUPS && !accounts.canRegister(email ?? '')) {
          json(403, { ok: false, inviteOnly: true, error: 'L4NT3RN is invite-only right now. Reach out to request access.' })
          return
        }
        const r = accounts.register(email ?? '', password ?? '')
        json(r.ok ? 201 : 400, r)
      }).catch(() => json(400, { ok: false, error: 'Bad request.' }))
      return
    }
    if (url.pathname === '/auth/login' && req.method === 'POST') {
      readJson(req).then((b) => {
        const { email, password } = b as { email?: string; password?: string }
        const r = accounts.login(email ?? '', password ?? '')
        if (r) json(200, r)
        else { recordAuthFailure('login', clientIp(req)); json(401, { ok: false, error: 'Incorrect email or password.' }) }
      }).catch(() => json(400, { ok: false, error: 'Bad request.' }))
      return
    }
    if (url.pathname === '/auth/me' && req.method === 'GET') {
      const token = (req.headers['authorization'] ?? '').replace(/^Bearer\s+/i, '')
      const account = accounts.accountForToken(token)
      if (account) json(200, { ok: true, account }); else json(401, { ok: false, error: 'Not authenticated.' })
      return
    }
    json(404, { ok: false, error: 'Unknown auth route.' })
    return
  }

  // ── Log access for the web analyzer (l4nt3rn.app/tools) ──────────────────────
  // Read-only access to the signed-in account's OWN logs, so the analyzer can pull
  // every character's history into one place instead of asking people to find files
  // on disk. Three things make this safe to expose:
  //   • It requires a real account token — there is no ?user= device-bucket fallback
  //     here, deliberately: that bucket is an unauthenticated guessable name, fine
  //     for a device's own settings but not for handing out logs.
  //   • The directory is resolved FROM the token (acct-<id>, exactly as the gateway
  //     keys sessions), never from anything the caller sends, so there is no request
  //     shape that reaches another account's logs.
  //   • LogStore validates the filename against `<charslug>-<YYYY-MM-DD>.log` and
  //     joins it to that directory, so traversal has nowhere to go.
  // Logs can contain private conversation, so this stays account-only forever —
  // don't add a shared-token path to it later.
  if (ACCOUNTS_ENABLED && (url.pathname === '/logs' || url.pathname === '/logs/read' ||
                           url.pathname === '/logs/events' || url.pathname === '/logs/lich' ||
                           url.pathname === '/logs/export')) {
    const json = (code: number, body: unknown) => {
      res.writeHead(code, { 'Content-Type': 'application/json', ...cors }); res.end(JSON.stringify(body))
    }
    const token = (req.headers['authorization'] ?? '').replace(/^Bearer\s+/i, '')
    const account = token ? accounts.accountForToken(token) : null
    if (!account) { json(401, { ok: false, error: 'Not authenticated.' }); return }
    if (req.method !== 'GET') { json(405, { ok: false, error: 'GET only.' }); return }

    // Same identity the gateway uses, so these are the very logs this account's
    // sessions wrote — see gateway.ts (`acct-${account.id}`).
    const store = new LogStore(users.get(`acct-${account.id}`).dir)

    // Both kinds of log this account has on the server. L4NT3RN's own (flat, one per
    // character per day) and, when the server has been running Lich for them, Lich's
    // — which are the better record, since nothing has been flattened out of them.
    if (url.pathname === '/logs') {
      let lich: ReturnType<typeof listLichLogs> = []
      try { lich = listLichLogs(userLichHome(DATA_DIR, `acct-${account.id}`)) } catch { /* none */ }
      json(200, { ok: true, files: store.listFiles(), lich })
      return
    }

    // Everything of theirs, as a zip. An HTTP route rather than a gateway channel
    // because the payload is binary and can run to hundreds of MB — pushing that
    // through the WebSocket's JSON envelope would mean base64 and the whole archive
    // in memory. Streams instead, one file at a time.
    if (url.pathname === '/logs/export') {
      const home = userLichHome(DATA_DIR, `acct-${account.id}`)
      const stamp = new Date().toISOString().slice(0, 10)
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="lantern-lich-${stamp}.zip"`,
        ...cors,
      })
      try {
        exportUserLichData(home, res, { includeLogs: url.searchParams.get('logs') !== '0' })
      } catch {
        // Headers are already out, so the only honest signal left is a short file —
        // better than hanging the download.
      }
      res.end()
      return
    }

    if (url.pathname === '/logs/lich') {
      const rel = url.searchParams.get('path') ?? ''
      try {
        json(200, { ok: true, ...readLichLog(userLichHome(DATA_DIR, `acct-${account.id}`), rel) })
      } catch {
        json(404, { ok: false, error: 'No such log.' })
      }
      return
    }

    const name = url.searchParams.get('name') ?? ''
    // A day of heavy play is a few MB; the analyzer wants whole files, but an
    // unbounded read would let one request pull the entire directory into memory.
    const asked = Number(url.searchParams.get('maxBytes') ?? 0)
    const maxBytes = Math.min(Math.max(asked || LOG_READ_DEFAULT, 64 * 1024), LOG_READ_MAX)
    try {
      // /logs/events takes the .log name too — readEvents derives the sidecar name
      // itself, so the validated-filename jail covers both and no request can name
      // an arbitrary file by supplying its own extension.
      const read = url.pathname === '/logs/events'
        ? store.readEvents(name, maxBytes)
        : store.readFile(name, maxBytes)
      json(200, { ok: true, ...read })
    } catch {
      // readFile throws for both "bad name" and "missing" — don't distinguish, so
      // this can't be used to probe which log files exist.
      json(404, { ok: false, error: 'No such log.' })
    }
    return
  }

  res.writeHead(404, cors); res.end()
})

const LOG_READ_DEFAULT = 4 * 1024 * 1024
const LOG_READ_MAX     = 16 * 1024 * 1024

function readJson(req: import('http').IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let data = ''
    req.on('data', (c) => { data += c; if (data.length > 1e6) req.destroy() })
    req.on('end', () => { try { resolve(JSON.parse(data)) } catch (e) { reject(e) } })
    req.on('error', reject)
  })
}

gateway = attachGateway(httpServer, users, server, ACCOUNTS_ENABLED ? accounts : null)

// Needs the gateway: a character connected through this server is left alone, since a
// second login would take it over (see rewards-cron.ts).
startRewardsCron({
  dataDir: DATA_DIR, users, accounts,
  isOnline: (name) => {
    const n = name.toLowerCase()
    return !!gateway?.snapshot().sessions.some(s => s.gameConnected && s.charName.toLowerCase() === n)
  },
})

httpServer.listen(PORT, () => {
  announceBoot(DATA_DIR)
  // eslint-disable-next-line no-console
  console.log(`[l4nt3rn-server] listening on :${PORT}  (ws at /ws, data in ${DATA_DIR})`)
  if (!process.env['MAGILOOM_TOKEN']) {
    // eslint-disable-next-line no-console
    console.warn('[l4nt3rn-server] MAGILOOM_TOKEN is not set — the /ws gateway is OPEN. Set it before exposing this server.')
  }
  if (process.env['MAGILOOM_REQUIRE_ACCOUNT'] === '1' && !ACCOUNTS_ENABLED) {
    // eslint-disable-next-line no-console
    console.warn('[l4nt3rn-server] MAGILOOM_REQUIRE_ACCOUNT=1 but MAGILOOM_ACCOUNTS_ENABLED is off — account enforcement is INACTIVE (no account layer to enforce). Set MAGILOOM_ACCOUNTS_ENABLED=1.')
  }
})

// ── Lich log retention ──────────────────────────────────────────────────────────
// Lich never removes its own session logs, so without this /data fills and every
// uncaught write in the server starts throwing ENOSPC at whichever client happened
// to touch it. Runs at boot — which is also what clears a volume that has ALREADY
// filled, since a redeploy is the one thing guaranteed to happen after that — and
// every six hours thereafter to catch long-lived deploys.
const PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000

/**
 * The storage allowance for one data bucket. Signed-in users bucket as `acct-<id>`
 * (see gateway.ts), so the plan is resolved from the account store; anything else —
 * a legacy device bucket from before sign-in was required — gets the free limits.
 *
 * The user's own retention setting is a REQUEST: resolveRetentionDays clamps it to
 * the plan server-side, so a patched settings.json can't buy retention.
 */
function budgetForUser(userId: string): { maxAgeDays: number; maxBytes: number } {
  const id = /^acct-(.+)$/.exec(userId)?.[1]
  const account = id ? accounts.getAccount(id) : null
  const state = account
    ? { tier: account.tier, prevTier: account.prevTier, tierChangedAt: account.tierChangedAt }
    : { tier: 'free' as const }
  const limits = effectiveLimits(state)
  return {
    maxAgeDays: resolveRetentionDays(state, users.get(userId).settings.get('lichLogRetentionDays')),
    maxBytes:   limits.maxBytes,
  }
}

function runLogPrune(): void {
  try {
    // The prune cadence doubles as the disk check: warn before the volume fills.
    const vol = volumeUsage(DATA_DIR)
    checkDisk(vol?.pct, vol?.free)
  } catch { /* statfs unsupported: /admin shows the same gap */ }
  try {
    const r = pruneAllUsers(DATA_DIR, budgetForUser)
    if (r.removed) {
      // The dashboard's log-size walk is cached for a minute; pruning invalidates it
      // so /admin doesn't keep reporting space that has already been reclaimed.
      invalidateDiskCache()
      const mb = (n: number): string => (n / 1048576).toFixed(0)
      // Break the total down by category — "2 GB reclaimed" doesn't say whether the
      // policy that mattered was retention, the byte ceiling, or the map de-dup.
      // eslint-disable-next-line no-console
      console.log(`[l4nt3rn-server] pruned ${r.removed} file(s), ${mb(r.bytes)} MB ` +
        `reclaimed across ${r.users} user(s) — lich logs ${mb(r.byKind.lichLogs)} MB, ` +
        `lantern logs ${mb(r.byKind.magiloomLogs)} MB, lich maps ${mb(r.byKind.lichMaps)} MB`)
    }
  } catch (err) {
    // Retention is housekeeping; a failure here must not stop the server booting.
    // eslint-disable-next-line no-console
    console.warn('[l4nt3rn-server] log prune failed:', err)
  }
}

runLogPrune()
const pruneTimer = setInterval(runLogPrune, PRUNE_INTERVAL_MS)
pruneTimer.unref()

function shutdown(signal: NodeJS.Signals): void {
  // Logged so a deploy being replaced reads as a stop, not a crash with no explanation.
  // eslint-disable-next-line no-console
  console.log(`[l4nt3rn-server] ${signal} received, shutting down`)
  clearInterval(pruneTimer)
  stopRewardsCron()
  stopLichUpdateCron()
  stopSecurityWatch()
  users.dispose()
  map.dispose()
  httpServer.close()
  process.exit(0)
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
