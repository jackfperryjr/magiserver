import { join } from 'path'
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs'

// ── Operator notifications on Discord ───────────────────────────────────────────
// One webhook (MAGILOOM_DISCORD_WEBHOOK) into the operator's own channel: invite
// requests, Lich update scheduling, failed dispatches, a filling disk, restarts.
// Things that otherwise only show on /admin or in the Railway logs. The name and
// avatar the messages post under come from the webhook's own settings in Discord.
//
// Every send is fire-and-forget. Discord being down, or the variable being unset,
// must never affect what triggered the message.

// MAGILOOM_INVITE_WEBHOOK is the name set 054 shipped with, when the webhook only
// carried invite requests; still honoured so an existing Railway setting keeps working.
function webhook(): string {
  return (process.env['MAGILOOM_DISCORD_WEBHOOK'] || process.env['MAGILOOM_INVITE_WEBHOOK'] || '').trim()
}

/** Is a webhook set at all? (Lets a settings screen hide a Discord option that
 *  could never send.) */
export function discordConfigured(): boolean { return !!webhook() }

/** This server's public /admin URL, for clickable links. MAGILOOM_PUBLIC_URL wins;
 *  otherwise Railway's own RAILWAY_PUBLIC_DOMAIN, which it sets for any service with
 *  a public domain. Empty when neither is known (a local server). */
export function adminUrl(): string {
  const explicit = process.env['MAGILOOM_PUBLIC_URL']?.trim().replace(/\/+$/, '')
  if (explicit) return `${explicit}/admin`
  const domain = process.env['RAILWAY_PUBLIC_DOMAIN']?.trim()
  return domain ? `https://${domain}/admin` : ''
}

/** "[label](…/admin)" when the URL is known, else "label in /admin". */
export function adminLink(label: string): string {
  const url = adminUrl()
  return url ? `[${label}](${url})` : `${label} in /admin`
}

/** Post a message. Mentions are always off: several messages carry text from
 *  outside (an invite note, a PR title, an error), none of which may ping anyone. */
export function notify(content: string): void {
  const url = webhook()
  if (!url) return
  fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: content.slice(0, 1900), allowed_mentions: { parse: [] } }),
  }).catch(() => { /* deliberately silent: the event itself already happened */ })
}

/** A time as the operator reads it, e.g. "Sun 3:00 AM CST". */
export function when(ms: number, tz = 'America/Chicago'): string {
  return new Date(ms).toLocaleString('en-US', {
    timeZone: tz, weekday: 'short', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  })
}

// ── Boot ─────────────────────────────────────────────────────────────────────────
// Railway stamps each deploy with its commit. Comparing it with the last boot tells a
// deploy (new commit) apart from a restart of the same build: a crash, a manual
// restart, or the platform moving the container. The second is the one worth a look.

export type BootKind = 'first' | 'deploy' | 'restart'

export function classifyBoot(prevCommit: string | null, commit: string): BootKind {
  if (prevCommit === null) return 'first'
  return prevCommit === commit ? 'restart' : 'deploy'
}

export function announceBoot(dataDir: string): void {
  const commit  = process.env['RAILWAY_GIT_COMMIT_SHA']?.trim() || 'local'
  const message = process.env['RAILWAY_GIT_COMMIT_MESSAGE']?.split('\n')[0]?.trim() ?? ''
  const file = join(dataDir, 'last-boot.json')
  let prev: { commit: string; at: number } | null = null
  try { if (existsSync(file)) prev = JSON.parse(readFileSync(file, 'utf8')) } catch { /* treat as first */ }
  try {
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(file, JSON.stringify({ commit, at: Date.now() }))
  } catch { /* a read-only disk shows up elsewhere */ }

  const kind = classifyBoot(prev?.commit ?? null, commit)
  const sha = commit.slice(0, 7)
  if (kind === 'deploy') {
    notify(`🚀 **Deployed** \`${sha}\`${message ? ` · ${message}` : ''}`)
  } else if (kind === 'restart') {
    const up = prev ? ` (last boot ${when(prev.at)})` : ''
    notify(`🔁 **Restarted** on the same build \`${sha}\`${up}: a crash, a manual restart, or Railway moving the container. ${adminLink('Check /admin')}`)
  } else {
    notify(`🟢 **Server started** \`${sha}\``)
  }
}

// ── Disk ─────────────────────────────────────────────────────────────────────────
// Warned once per crossing: again only after usage has dropped back under the line
// (the pruner caught up) and climbed over it again, so a full disk doesn't page every
// six hours.

export const DISK_WARN_PCT = 85
let diskWarned = false

export function checkDisk(pct: number | null | undefined, freeBytes?: number): void {
  if (pct == null) return
  if (pct < DISK_WARN_PCT - 5) { diskWarned = false; return }
  if (pct < DISK_WARN_PCT || diskWarned) return
  diskWarned = true
  const free = freeBytes != null ? ` (${(freeBytes / 1073741824).toFixed(1)} GB free)` : ''
  notify(`💾 **/data is ${pct}% full**${free}. Logs are pruned every 6h; ${adminLink('Prune now from /admin')} if it keeps climbing.`)
}

/** Test hook. */
export function _resetDiskWarning(): void { diskWarned = false }
