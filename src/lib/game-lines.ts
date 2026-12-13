// ── Main-window text lines from the raw game stream ─────────────────────────────
// Turns StormFront XML chunks into the lines a player reads in the main window,
// plus a marker at each game prompt. Inline markup (links, bold, presets) is
// dropped without breaking the line, unlike stripToLines, which splits at every
// tag. Text that belongs elsewhere is left out: other streams, components (room
// text, exp), inventory and dialog payloads, the room-name line, and mono blocks.
//
// Chunks can split anywhere, including inside a tag, so a partial tag and a
// partial line carry over to the next feed.

export type GameLine = { text: string; separator?: false } | { text: ''; separator: true }

// Elements whose whole content is not main-window text.
const SKIP_CONTENT = new Set([
  'prompt', 'component', 'compdef', 'inv', 'dialogdata', 'opendialog',
  'right', 'left', 'spell', 'compass', 'casttime', 'roundtime',
])

function decode(s: string): string {
  return s.replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, '&')
}

function attr(tag: string, name: string): string | null {
  const m = new RegExp(`\\b${name}\\s*=\\s*(['"])(.*?)\\1`).exec(tag)
  return m ? m[2] : null
}

export class GameLineReader {
  private pending = ''              // an incomplete tag from the last chunk
  private line = ''
  private stream: string | null = null   // non-main stream in force (DR: until the next prompt)
  private skip: string[] = []       // open SKIP_CONTENT elements
  private roomName = false          // inside <style id="roomName"/> … <style id=""/>
  private mono = false              // inside <output class="mono"/> … <output class=""/>

  feed(chunk: string): GameLine[] {
    const out: GameLine[] = []
    let s = this.pending + chunk
    this.pending = ''
    const cut = s.lastIndexOf('<')
    if (cut !== -1 && s.indexOf('>', cut) === -1) { this.pending = s.slice(cut); s = s.slice(0, cut) }

    const re = /<[^>]*>|[^<]+/g
    let m: RegExpExecArray | null
    while ((m = re.exec(s)) !== null) {
      const tok = m[0]
      if (tok[0] !== '<') { this.text(tok, out); continue }

      const close = tok[1] === '/'
      const name = (/^<\/?\s*([\w-]+)/.exec(tok)?.[1] ?? '').toLowerCase()
      const selfClosing = /\/\s*>$/.test(tok)

      if (SKIP_CONTENT.has(name)) {
        if (close) {
          const i = this.skip.lastIndexOf(name)
          if (i !== -1) this.skip.length = i
          if (name === 'prompt') { this.flush(out); this.stream = null; out.push({ text: '', separator: true }) }
        } else if (!selfClosing) {
          this.skip.push(name)
        } else if (name === 'prompt') {
          this.flush(out); this.stream = null; out.push({ text: '', separator: true })
        }
        continue
      }
      switch (name) {
        case 'pushstream': this.stream = attr(tok, 'id') || 'unknown'; break
        case 'popstream':  this.stream = null; break
        case 'style':      this.roomName = attr(tok, 'id') === 'roomName'; break
        case 'output':     this.mono = attr(tok, 'class') === 'mono'; break
      }
    }
    return out
  }

  private hidden(): boolean {
    return this.skip.length > 0 || this.stream !== null || this.roomName || this.mono
  }

  private text(raw: string, out: GameLine[]): void {
    if (this.hidden()) {
      // A newline still ends whatever main text came before the hidden span.
      if (raw.includes('\n')) this.flush(out)
      return
    }
    const parts = decode(raw).split('\n')
    this.line += parts[0]
    for (let i = 1; i < parts.length; i++) { this.flush(out); this.line = parts[i] }
  }

  private flush(out: GameLine[]): void {
    const t = this.line.replace(/\r/g, '')
    this.line = ''
    if (t.trim()) out.push({ text: t })
  }
}
