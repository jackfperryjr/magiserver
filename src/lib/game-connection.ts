import { Socket } from 'net'
import { EventEmitter } from 'events'

export class GameConnection extends EventEmitter {
  private socket: Socket | null = null
  private buffer = ''
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  // Bumped by every connect attempt and by disconnect(). A socket (or a pending
  // retry) only counts while its generation is still current — anything older
  // belongs to a connection we've already replaced or dropped. Callers now tear
  // down Lich when 'disconnected' fires, so a stale close event must never be
  // reported: it would kill the connection that just replaced it.
  private gen = 0

  connectDirect(host: string, port: number, key: string): void {
    this.disconnect()
    const gen = ++this.gen
    const s = new Socket()
    this.socket = s
    s.setEncoding('latin1')
    s.setNoDelay(true) // commands are tiny and interactive: never hold one back for Nagle
    s.on('connect', () => {
      // Full game-server login. Talking straight to the game (no Lich), the server
      // needs the complete FE identification line, then two empty commands. The
      // bare "/FE:STORMFRONT" is only enough for Lich, which redoes this handshake
      // itself; the short form makes the game server accept the socket, then drop it.
      //
      // This is Lich's handshake to the byte (CLIENT_STRING + two "<c>" 300ms
      // apart). Lich always identifies as Wrayth, so every Lich session we parse
      // already gets Wrayth-mode output. Matching it means a direct login gets the
      // same server behavior instead of the older StormFront mode, which is also
      // what makes ECHOCOLUMN and FLAG DESCRIPTION OFF work. Commands still go out
      // bare (no "<c>" prefix), as they do through Lich.
      s.write(key + '\n', 'latin1')
      s.write('/FE:WRAYTH /VERSION:1.0.1.28 /P:WIN_UNKNOWN /XML\n', 'latin1')
      for (const delay of [300, 600]) {
        setTimeout(() => { if (this.socket === s && !s.destroyed) s.write('<c>\n', 'latin1') }, delay)
      }
      this.emit('connected')
    })
    s.on('data',  (c: string) => { this.buffer += c; this.flush() })
    s.on('close', ()          => { if (this.socket === s) this.socket = null; if (gen === this.gen) this.emit('disconnected') })
    s.on('error', (e)         => this.emit('error', e.message))
    s.connect(port, host)
  }

  connectWithKey(host: string, port: number, key: string): void {
    this.disconnect()
    const gen = ++this.gen
    this.emit('log', 'Attempting to connect to ' + host + ':' + port + '...')
    this._tryConnectWithKey(host, port, key, gen, 0)
  }

  private _tryConnectWithKey(host: string, port: number, key: string, gen: number, attempts: number): void {
    if (this.socket || gen !== this.gen) return
    const s = new Socket()
    s.setEncoding('latin1')
    s.setNoDelay(true) // see connectDirect
    let connected = false
    s.on('connect', () => {
      connected = true
      this.socket = s
      this.emit('log', 'Connected to Lich on port ' + port + ', sending key + FE token...')
      s.write(key + '\n', 'latin1')
      s.write('/FE:STORMFRONT\n', 'latin1')
      this.emit('connected')
    })
    s.on('data',  (c: string) => { this.buffer += c; this.flush() })
    // Emit 'disconnected' only for a socket that actually connected (not a failed
    // retry) and is still the current generation — disconnect() reports its own.
    s.on('close', ()          => { if (this.socket === s) this.socket = null; if (connected && gen === this.gen) this.emit('disconnected') })
    s.on('error', (err) => {
      s.destroy()
      if (err.message.includes('ECONNREFUSED') && attempts < 240) {
        setTimeout(() => this._tryConnectWithKey(host, port, key, gen, attempts + 1), 500)
      } else if (gen === this.gen) {
        this.emit('error', err.message)
      }
    })
    s.connect(port, host)
  }

  connect(host: string, port: number): void {
    this.disconnect()
    const gen = ++this.gen
    this.emit('log', 'Attempting to connect to ' + host + ':' + port + '...')
    this._tryConnect(host, port, gen, 0)
  }

  private _tryConnect(host: string, port: number, gen: number, attempts: number): void {
    if (this.socket || gen !== this.gen) return
    const s = new Socket()
    s.setEncoding('latin1')
    s.setNoDelay(true) // see connectDirect
    let connected = false
    s.on('connect', () => {
      connected = true
      this.socket = s
      this.emit('log', 'Connected to ' + host + ':' + port)
      this.emit('connected')
    })
    s.on('data',  (c: string) => { this.buffer += c; this.flush() })
    s.on('close', ()          => { if (this.socket === s) this.socket = null; if (connected && gen === this.gen) this.emit('disconnected') })
    s.on('error', (err) => {
      s.destroy()
      if (err.message.includes('ECONNREFUSED') && attempts < 240) {
        setTimeout(() => this._tryConnect(host, port, gen, attempts + 1), 500)
      } else if (gen === this.gen) {
        this.emit('error', err.message)
      }
    })
    s.connect(port, host)
  }

  getStatus(): 'connected' | 'disconnected' {
    return (this.socket && !this.socket.destroyed) ? 'connected' : 'disconnected'
  }

  /**
   * Drop the connection and abandon any in-flight retry loop. Reports
   * 'disconnected' SYNCHRONOUSLY when a live socket was dropped, rather than
   * leaving it to the socket's async 'close' — callers tear down Lich on that
   * event, so it has to land before the caller starts a replacement connection.
   */
  disconnect(): void {
    const wasLive = !!this.socket && !this.socket.destroyed
    this.gen++
    this.socket?.destroy()
    this.socket = null
    this.buffer = ''
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null }
    if (wasLive) this.emit('disconnected')
  }

  send(data: string): void {
    if (!this.socket || this.socket.destroyed) return
    this.socket.write(data.endsWith('\n') ? data : data + '\n', 'latin1')
  }

  /**
   * Emit complete logical chunks to the renderer.
   *
   * The game stream uses XML tags that can span multiple newlines, e.g.:
   *   <component id='room exits'>Obvious paths: southwest\n, west\n.</component>
   *
   * Strategy: emit a chunk whenever we see a complete self-closing tag OR a
   * close tag, OR a bare text line with no open tags. This ensures the parser
   * always receives complete XML units, never half-open tags.
   */
  private flush(): void {
    // Accumulate lines until all opened tags are closed, then emit as one chunk.
    // This handles multi-line XML like:
    //   <component id='room exits'>northeast\nnorthwest</component>
    // Special case: self-closing tags like <pushStream id='exp'/> are complete on one line.

    let pos   = 0
    const buf = this.buffer
    let depth = 0     // net open tag depth across accumulated lines
    let accum = ''

    while (pos < buf.length) {
      const nl = buf.indexOf('\n', pos)
      if (nl === -1) break  // incomplete line — wait

      const line = buf.slice(pos, nl)
      pos = nl + 1

      // Count tag depth change on this line
      const selfClose = (line.match(/<[a-zA-Z][^>]*\/>/g) ?? []).length
      const opens     = (line.match(/<[a-zA-Z][^>]*>/g) ?? []).length - selfClose
      const closes    = (line.match(/<\/[a-zA-Z]/g) ?? []).length
      depth += opens - closes

      if (accum) {
        accum += ' ' + line.trim()
      } else {
        accum = line
      }

      if (depth <= 0) {
        // If the accumulated line ends with a comma, it's a split list — keep going
        if (accum.trimEnd().endsWith(',')) {
          // don't emit yet, keep accumulating
        } else {
          if (accum.trim()) this.emit('data', accum + '\n')
          accum = ''
          depth = 0
        }
      }
    }

    // Put back any incomplete accumulation
    this.buffer = accum ? accum + buf.slice(pos) : buf.slice(pos)
    this.armIdleFlush()
  }

  // The tag-depth chunker above waits for balanced tags before emitting. DR's
  // StormFront stream can leave it mid-accumulation (unbalanced pushStream, prompt
  // quirks), stranding the initial room/vitals until the next command completes the
  // tags. If the stream goes quiet with data still buffered, emit it so the game
  // state shows without a nudge. A continuous burst keeps rescheduling this, so it
  // only fires once the stream truly settles.
  private armIdleFlush(): void {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null }
    if (!this.buffer) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      const pending = this.buffer
      if (pending.trim()) {
        this.buffer = ''
        this.emit('data', pending.endsWith('\n') ? pending : pending + '\n')
      }
    }, 300)
  }
}
