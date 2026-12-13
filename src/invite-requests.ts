import { notify, adminLink } from './discord-notify'
import type { IncomingMessage } from 'http'

// ── Invite requests: rate limit + Discord notification ──────────────────────────
// The request form is the one unauthenticated write the account layer exposes, so
// each address gets a few tries an hour. The store separately caps how many requests
// can be pending, so a determined spammer fills a bounded list, not the disk.

const WINDOW_MS = 60 * 60_000
const PER_WINDOW = 5
const hits = new Map<string, number[]>()

/** The caller's address. Railway sits in front, so the first X-Forwarded-For hop is
 *  the client; fall back to the socket for a local server. */
export function clientIp(req: IncomingMessage): string {
  const fwd = req.headers['x-forwarded-for']
  const first = (Array.isArray(fwd) ? fwd[0] : fwd)?.split(',')[0]?.trim()
  return first || req.socket.remoteAddress || 'unknown'
}

/** Count one attempt from `ip`; false once it's over the hourly allowance. */
export function allowRequest(ip: string, now = Date.now()): boolean {
  const recent = (hits.get(ip) ?? []).filter(t => now - t < WINDOW_MS)
  if (recent.length >= PER_WINDOW) { hits.set(ip, recent); return false }
  recent.push(now)
  hits.set(ip, recent)
  if (hits.size > 5000) {   // forget idle addresses so the map can't grow without bound
    for (const [k, v] of hits) if (!v.some(t => now - t < WINDOW_MS)) hits.delete(k)
  }
  return true
}

/** Post a new request to the operator's Discord channel (see discord-notify.ts). */
export function notifyInviteRequest(email: string, note: string): void {
  notify(`📨 **New invite request:** ${email}` + (note ? `\n> ${note}` : '') + `\n${adminLink('Approve or decline in /admin')}`)
}
