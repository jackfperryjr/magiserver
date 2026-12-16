// ── Account (subscription) reward on store.play.net ─────────────────────────────
// The half of the daily rewards that isn't in the game: signing in to the Simu store
// and pressing "claim" on the subscription bonus. Ported from the
// elanthia-online/simu-rewards action lootify used to run — same pages, same form,
// same success/failure tests — so a change in behaviour here is a change on Simu's
// side, not a reinterpretation of ours.
//
// No HTML library: the page is read for four things (the CSRF token, the signed-in
// name, the reward message, the balance), each a single element, and a parser
// dependency would be the only one on the server for it. The extractors below are
// the selectors simu-rewards used, written out.

const CLAIM_URL = 'https://store.play.net/Store/ClaimReward'

function signinUrl(game: string): string {
  return game.toUpperCase().startsWith('GS')
    ? 'https://store.play.net/Account/SignIn?returnURL=%2Fstore%2Fpurchase%2Fgs'
    : 'https://store.play.net/Account/SignIn?returnURL=%2Fstore%2Fpurchase%2Fdr'
}

// ── Cookies + redirects ─────────────────────────────────────────────────────────
// The sign-in POST answers with a redirect that sets the session cookie, so fetch's
// own redirect following (which drops Set-Cookie on the hops) can't be used.

export class CookieJar {
  private readonly jar = new Map<string, string>()
  take(res: Response): void {
    const lines = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []
    for (const line of lines) {
      const pair = line.split(';', 1)[0] ?? ''
      const eq = pair.indexOf('=')
      if (eq <= 0) continue
      const name = pair.slice(0, eq).trim()
      const value = pair.slice(eq + 1).trim()
      // An expired/emptied cookie is how a server deletes one.
      if (!value || /;\s*max-age=0\b/i.test(line) || /;\s*expires=Thu, 01 Jan 1970/i.test(line)) this.jar.delete(name)
      else this.jar.set(name, value)
    }
  }
  header(): string { return [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ') }
}

async function request(jar: CookieJar, url: string, init: { method?: string; body?: URLSearchParams } = {}): Promise<string> {
  let method = init.method ?? 'GET'
  let body: URLSearchParams | undefined = init.body
  for (let hop = 0; hop < 10; hop++) {
    const headers: Record<string, string> = { 'User-Agent': 'Mozilla/5.0 (compatible; daily-rewards)' }
    const cookie = jar.header()
    if (cookie) headers['Cookie'] = cookie
    const res = await fetch(url, { method, body, headers, redirect: 'manual', signal: AbortSignal.timeout(30_000) })
    jar.take(res)
    const loc = res.headers.get('location')
    if (res.status >= 300 && res.status < 400 && loc) {
      url = new URL(loc, url).toString()
      // 307/308 repeat the request as is; everything else becomes a GET.
      if (res.status !== 307 && res.status !== 308) { method = 'GET'; body = undefined }
      continue
    }
    return await res.text()
  }
  throw new Error('store.play.net redirected too many times')
}

// ── Page reading ────────────────────────────────────────────────────────────────

function decode(s: string): string {
  return s.replace(/&nbsp;/g, ' ').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&')
}
function textOf(html: string): string {
  for (let prev = ''; prev !== html;) { prev = html; html = html.replace(/<[^>]*>/g, ' ') }
  return decode(html).replace(/\s+/g, ' ').trim()
}

function attrOf(tag: string, name: string): string | null {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag)
  return m ? decode(m[1] ?? m[2] ?? m[3] ?? '') : null
}

/** `[name='…']` — the value of the first input with that name. */
export function inputValue(html: string, name: string): string | null {
  for (const m of html.matchAll(/<input\b[^>]*>/gi)) {
    if (attrOf(m[0], 'name') === name) return attrOf(m[0], 'value')
  }
  return null
}

/** Inner HTML of the first element matching `test` on its opening tag, to its
 *  matching close (nesting of the same tag name counted). */
function elementInner(html: string, test: (openTag: string) => boolean): string | null {
  const open = /<([a-z][a-z0-9]*)\b[^>]*>/gi
  let m: RegExpExecArray | null
  while ((m = open.exec(html)) !== null) {
    if (!test(m[0])) continue
    const tag = m[1]!.toLowerCase()
    const start = m.index + m[0].length
    const re = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'gi')
    re.lastIndex = start
    let depth = 1, t: RegExpExecArray | null
    while ((t = re.exec(html)) !== null) {
      if (t[0].endsWith('/>')) continue
      depth += t[1] ? -1 : 1
      if (depth === 0) return html.slice(start, t.index)
    }
    return html.slice(start)
  }
  return null
}

const hasClass = (tag: string, cls: string): boolean =>
  (attrOf(tag, 'class') ?? '').split(/\s+/).includes(cls)

/** `#id` text. */
export function textById(html: string, id: string): string {
  const inner = elementInner(html, t => attrOf(t, 'id') === id)
  return inner == null ? '' : textOf(inner)
}
/** `.cls` text (the first match). */
export function textByClass(html: string, cls: string): string {
  const inner = elementInner(html, t => hasClass(t, cls))
  return inner == null ? '' : textOf(inner)
}
/** `.balance > span` text. */
export function balanceOf(html: string): string {
  const inner = elementInner(html, t => hasClass(t, 'balance'))
  if (inner == null) return ''
  const span = elementInner(inner, t => /^<span\b/i.test(t))
  return span == null ? '' : textOf(span)
}

// ── The claim ───────────────────────────────────────────────────────────────────

export interface StoreRewardResult {
  /** "claimed …", or the store's "Next subscription bonus …" when already claimed. */
  message: string
  balance: string
  claimed: boolean
}

export async function claimStoreReward(account: string, password: string, game: string): Promise<StoreRewardResult> {
  const jar = new CookieJar()
  const signin = signinUrl(game)

  const token = inputValue(await request(jar, signin), '__RequestVerificationToken')
  if (!token) throw new Error('store: could not read the sign-in form (no CSRF token)')

  const page = await request(jar, signin, {
    method: 'POST',
    body: new URLSearchParams({ UserName: account, Password: password, __RequestVerificationToken: token }),
  })
  const who = textById(page, 'login')
  if (!who.toLowerCase().includes(account.toLowerCase())) {
    if (who.toLowerCase().includes('sign in')) throw new Error('store: sign-in refused — the password is probably wrong')
    throw new Error('store: sign-in did not land on a signed-in page')
  }

  const next = textByClass(page, 'RewardMessage')
  if (next.toLowerCase().startsWith('next subscription bonus')) {
    return { message: next, balance: balanceOf(page), claimed: false }
  }

  const claim = await request(jar, CLAIM_URL, {
    method: 'POST',
    body: new URLSearchParams({ game: game.toUpperCase().startsWith('GS') ? 'GS' : 'DR' }),
  })
  const message = textByClass(claim, 'RewardMessage')
  if (message.toLowerCase().startsWith('claimed')) return { message, balance: balanceOf(claim), claimed: true }
  throw new Error(`store: the claim page did not confirm a reward${message ? ` ("${message.slice(0, 120)}")` : ''}`)
}
