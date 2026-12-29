import { EventEmitter } from 'events'
import type { CharStatus } from './char-status'

// ── Mission board: every live character of one account ───────────────────────────
// Each game session posts its character's status here (keyed by the session's conn
// id); mission-control connections read the whole board and follow its changes.
// One board per user context, so an account only ever sees its own characters.
//
// Events: 'update' (conn, CharEntry) and 'remove' (conn).

export interface CharEntry extends CharStatus { conn: string }

export class MissionBoard extends EventEmitter {
  private readonly entries = new Map<string, CharEntry>()

  update(conn: string, status: CharStatus): void {
    const entry = { ...status, conn }
    this.entries.set(conn, entry)
    this.emit('update', conn, entry)
  }

  remove(conn: string): void {
    if (this.entries.delete(conn)) this.emit('remove', conn)
  }

  has(conn: string): boolean { return this.entries.has(conn) }

  snapshot(): CharEntry[] { return [...this.entries.values()] }
}
