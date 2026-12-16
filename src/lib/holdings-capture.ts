import type { HoldingItem } from './holdings-store'

// ── Reading INVENTORY LIST / VAULT STANDARD reports off a raw game stream ──────
// The daily rewards run (rewards-cron.ts) logs every character in by itself, with
// no client attached, so the reports it asks for have to be read here, from the
// raw StormFront XML. The web/desktop client reads the same reports with its own
// HoldingsReader (magiloom src/renderer/src/lib/holdings.ts), from lines its parser
// has already built. The two must agree on what an item is and how deep it sits, or
// the account inventory would change shape depending on who captured it:
//
//   INVENTORY LIST — opens with "...rummage about your person, taking stock of your
//   possessions", then one link per row. A worn item is `remove #id`; anything inside
//   a container is `get #id in #id`, with one more ` in #id` per level down. Depth is
//   that count, exactly as the client computes it.
//       <d cmd='remove #52110553'>a rugged brown backpack</d>
//          -<d cmd='get #52110571 in #52110553'>a vial of ithor potion</d>
//
//   VAULT — after "Vault Inventory:", monospaced numbered rows indented by depth, five
//   columns a level. Depth is (indent − shallowest indent) / 5, as in the client.
//            (6)  a mottled green leather weapon harness
//                 (7)  a steel throwing hammer with a tempered head
//
// A report runs to the prompt that ends it; the game sends each as one response.
// Pure (no sockets, no clock) so it can be tested against captures.

export type CapturedKind = 'inv' | 'vault'

export type StreamEvent =
  | { type: 'line';      text: string }                      // a text line, tags stripped
  | { type: 'prompt';    time: number }                      // server time, seconds
  | { type: 'roundtime'; until: number }                     // server time, seconds
  | { type: 'report';    kind: CapturedKind; items: HoldingItem[] }

const INV_START_RE   = /rummage about your person, taking stock of your possessions/i
const VAULT_START_RE = /\bVault Inventory:/i
const INV_ROW_RE     = /^\s*-?<d cmd=(['"])(remove #\d+|get #\d+((?: in #\d+)+))\1>([^<]*)<\/d>\s*$/
const VAULT_ROW_RE   = /^(\s+)\(\d+\)\s+(.+?)\s*$/

export function decodeEntities(s: string): string {
  return s.replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, '&')
}

/** Remove markup until none is left: one pass can leave a tag behind when removing
 *  another joins its pieces ("<<b>x>"). */
export function removeTags(s: string): string {
  for (let prev = ''; prev !== s;) { prev = s; s = s.replace(/<[^>]*>/g, '') }
  return s
}

/** A raw line as the player would read it: tags removed, entities decoded. */
export function stripTags(raw: string): string {
  return decodeEntities(removeTags(raw))
}

export class StreamReader {
  private buf = ''
  private kind: CapturedKind | null = null
  private inv: HoldingItem[] = []
  private vault: { name: string; indent: number }[] = []

  /** Feed a chunk as it came off the socket. Returns what it completed. */
  feed(chunk: string): StreamEvent[] {
    this.buf += chunk
    const out: StreamEvent[] = []
    let nl: number
    while ((nl = this.buf.indexOf('\n')) !== -1) {
      const raw = this.buf.slice(0, nl).replace(/\r$/, '')
      this.buf = this.buf.slice(nl + 1)
      this.line(raw, out)
    }
    // A prompt is the last thing in its response and usually has no newline after
    // it. Waiting for one would leave every report unfinished until the next line of
    // room chatter, so a complete prompt still in the buffer is handled now.
    const p = this.buf.lastIndexOf('</prompt>')
    if (p !== -1) {
      const raw = this.buf.slice(0, p + '</prompt>'.length)
      this.buf = this.buf.slice(p + '</prompt>'.length)
      this.line(raw, out)
    }
    return out
  }

  private line(raw: string, out: StreamEvent[]): void {
    for (const m of raw.matchAll(/<roundTime value=['"](\d+)['"]/g)) out.push({ type: 'roundtime', until: Number(m[1]) })

    // Text before a prompt on the same line belongs to the response the prompt ends.
    const pi = raw.indexOf('<prompt')
    const body = pi === -1 ? raw : raw.slice(0, pi)
    this.row(body, out)

    if (pi !== -1) {
      this.finish(out)
      const t = /<prompt time=['"](\d+)['"]/.exec(raw.slice(pi))
      out.push({ type: 'prompt', time: t ? Number(t[1]) : 0 })
    }
  }

  private row(raw: string, out: StreamEvent[]): void {
    const text = stripTags(raw)
    if (text.trim()) out.push({ type: 'line', text })

    if (INV_START_RE.test(text))   { this.finish(out); this.kind = 'inv';   return }
    if (VAULT_START_RE.test(text)) { this.finish(out); this.kind = 'vault'; return }

    if (this.kind === 'inv') {
      const m = INV_ROW_RE.exec(raw)
      if (m) this.inv.push({ name: decodeEntities(m[4]!).trim(), depth: m[3] ? m[3].split(' in ').length - 1 : 0 })
    } else if (this.kind === 'vault') {
      const m = VAULT_ROW_RE.exec(text)
      if (m) this.vault.push({ name: m[2]!, indent: m[1]!.length })
    }
  }

  private finish(out: StreamEvent[]): void {
    const kind = this.kind
    if (!kind) return
    if (kind === 'inv') {
      out.push({ type: 'report', kind, items: this.inv })
    } else {
      const base = Math.min(...this.vault.map(r => r.indent), Infinity)
      out.push({
        type: 'report', kind,
        items: this.vault.map(r => ({ name: r.name, depth: Math.max(0, Math.round((r.indent - base) / 5)) })),
      })
    }
    this.kind = null
    this.inv = []
    this.vault = []
  }
}
