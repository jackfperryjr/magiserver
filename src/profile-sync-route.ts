import type { IncomingMessage, ServerResponse } from 'http'
import type { UserRegistry } from './user-context'
import type { AccountStore } from './accounts'
import { ensureUserScriptsDir } from './lich-home'
import { writeFile } from './lich-files'
import { SYNC_TOKEN_RE, type SyncDir } from './lib/profile-sync-store'
import { recordAuthFailure } from './security-watch'
import { clientIp } from './invite-requests'

// ── POST /sync/profiles — a GitHub workflow pushes a repo's Lich files here ──────
// Called server-to-server from the user's own Actions run (see the workflow Lantern
// hands out in Settings → Lich → GitHub sync), so no CORS. Body:
//   { repo?: "owner/name", commit?: "<sha>", files: [{ dir?, name, content }] }
// `dir` is "profiles" (setup YAML, the default — older workflows don't send it) or
// "custom" (the user's own .lic scripts, which Lich loads from scripts/custom/).
// Every file is written through lich-files' path jail, overwriting what's there —
// while sync is on, the repo wins. Files missing from the push are left alone
// (never deleted), so a bad push can't wipe a setup or a script.

const MAX_BODY  = 8 * 1024 * 1024
const MAX_FILE  = 1024 * 1024
const MAX_FILES = 200
// Bare file names only — no separators, no leading dot — with the one extension
// each folder takes.
const NAME_RE: Record<SyncDir, RegExp> = {
  profiles: /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,120}\.ya?ml$/,
  custom:   /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,120}\.lic$/,
}
const isSyncDir = (d: unknown): d is SyncDir => d === 'profiles' || d === 'custom'

interface Deps { users: UserRegistry; accounts: AccountStore; dataDir: string }

function reply(res: ServerResponse, code: number, body: unknown): void {
  res.writeHead(code, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > MAX_BODY) { reject(new Error('too large')); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

export async function handleProfileSyncPush(req: IncomingMessage, res: ServerResponse, deps: Deps): Promise<void> {
  if (req.method !== 'POST') { reply(res, 405, { ok: false, error: 'POST only.' }); return }

  // One generic 401 for every token failure, so the route can't be used to probe
  // which account ids exist.
  const token = (req.headers['authorization'] ?? '').replace(/^Bearer\s+/i, '').trim()
  const m = SYNC_TOKEN_RE.exec(token)
  const account = m ? deps.accounts.getAccount(m[1]!) : null
  const user = account ? deps.users.get(`acct-${account.id}`) : null
  if (!m || !user || !user.profileSync.verify(m[2]!)) {
    recordAuthFailure('sync', clientIp(req))
    reply(res, 401, { ok: false, error: 'Invalid sync token. Generate a new one in Lantern → Settings → Lich → GitHub sync.' })
    return
  }
  if (!user.profileSync.enabled) {
    reply(res, 403, { ok: false, error: 'GitHub sync is turned off for this account. Turn it on in Lantern → Settings → Lich.' })
    return
  }

  let body: { repo?: unknown; commit?: unknown; files?: unknown }
  try { body = JSON.parse(await readBody(req)) }
  catch { reply(res, 400, { ok: false, error: `Body must be JSON under ${MAX_BODY / 1024 / 1024} MB.` }); return }

  const raw = Array.isArray(body.files) ? body.files as { dir?: unknown; name?: unknown; content?: unknown }[] : null
  if (!raw || raw.length === 0) { reply(res, 400, { ok: false, error: 'No files in the push.' }); return }
  if (raw.length > MAX_FILES) { reply(res, 400, { ok: false, error: `At most ${MAX_FILES} files per push.` }); return }

  // Validate everything before writing anything, so a bad push changes nothing.
  const seen = new Set<string>()
  const files: { rel: string; content: string }[] = []
  for (const f of raw) {
    const dir = f.dir === undefined ? 'profiles' : f.dir
    if (!isSyncDir(dir)) { reply(res, 400, { ok: false, error: `Unknown folder: ${JSON.stringify(f.dir)} (profiles or custom).` }); return }
    const name = typeof f.name === 'string' ? f.name : ''
    if (!NAME_RE[dir].test(name)) {
      reply(res, 400, { ok: false, error: `Not a ${dir === 'profiles' ? 'setup file' : '.lic script'} name: ${JSON.stringify(f.name)}` }); return
    }
    const rel = `${dir}/${name}`
    if (typeof f.content !== 'string') { reply(res, 400, { ok: false, error: `${rel}: content must be text.` }); return }
    if (Buffer.byteLength(f.content) > MAX_FILE) { reply(res, 400, { ok: false, error: `${rel} is over 1 MB.` }); return }
    if (seen.has(rel.toLowerCase())) { reply(res, 400, { ok: false, error: `${rel} appears twice.` }); return }
    seen.add(rel.toLowerCase())
    files.push({ rel, content: f.content })
  }

  const scripts = ensureUserScriptsDir(deps.dataDir, user.userId)
  const written: string[] = []
  try {
    for (const f of files) {
      writeFile(scripts, f.rel, f.content)
      written.push(f.rel)
    }
  } catch (e) {
    reply(res, 500, { ok: false, error: `Write failed after ${written.length} file(s): ${String(e)}` })
    return
  }

  const str = (v: unknown, max: number) => typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined
  const rec = { at: Date.now(), commit: str(body.commit, 64), repo: str(body.repo, 200), files: written }
  user.profileSync.recordSync(rec)
  reply(res, 200, { ok: true, written, at: rec.at })
}
