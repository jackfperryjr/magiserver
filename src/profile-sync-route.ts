import type { IncomingMessage, ServerResponse } from 'http'
import type { UserRegistry } from './user-context'
import type { AccountStore } from './accounts'
import { ensureUserScriptsDir } from './lich-home'
import { writeFile } from './lich-files'
import { SYNC_TOKEN_RE } from './lib/profile-sync-store'
import { recordAuthFailure } from './security-watch'
import { clientIp } from './invite-requests'

// ── POST /sync/profiles — a GitHub workflow pushes a repo's setup files here ─────
// Called server-to-server from the user's own Actions run (see the workflow Lantern
// hands out in Settings → Lich → GitHub sync), so no CORS. Body:
//   { repo?: "owner/name", commit?: "<sha>", files: [{ name, content }] }
// Every file is written into the account's profiles/ through lich-files' path jail,
// overwriting what's there — while sync is on, the repo wins. Files missing from
// the push are left alone (never deleted), so a bad push can't wipe a setup.

const MAX_BODY  = 8 * 1024 * 1024
const MAX_FILE  = 1024 * 1024
const MAX_FILES = 200
// A bare file name — no separators, no leading dot — ending .yaml/.yml.
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,120}\.ya?ml$/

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

  const files = Array.isArray(body.files) ? body.files as { name?: unknown; content?: unknown }[] : null
  if (!files || files.length === 0) { reply(res, 400, { ok: false, error: 'No files in the push.' }); return }
  if (files.length > MAX_FILES) { reply(res, 400, { ok: false, error: `At most ${MAX_FILES} files per push.` }); return }

  // Validate everything before writing anything, so a bad push changes nothing.
  const seen = new Set<string>()
  for (const f of files) {
    const name = typeof f.name === 'string' ? f.name : ''
    if (!NAME_RE.test(name)) { reply(res, 400, { ok: false, error: `Not a setup file name: ${JSON.stringify(f.name)}` }); return }
    if (typeof f.content !== 'string') { reply(res, 400, { ok: false, error: `${name}: content must be text.` }); return }
    if (Buffer.byteLength(f.content) > MAX_FILE) { reply(res, 400, { ok: false, error: `${name} is over 1 MB.` }); return }
    if (seen.has(name.toLowerCase())) { reply(res, 400, { ok: false, error: `${name} appears twice.` }); return }
    seen.add(name.toLowerCase())
  }

  const scripts = ensureUserScriptsDir(deps.dataDir, user.userId)
  const written: string[] = []
  try {
    for (const f of files as { name: string; content: string }[]) {
      writeFile(scripts, `profiles/${f.name}`, f.content)
      written.push(f.name)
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
