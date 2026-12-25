import { DurableObject } from "cloudflare:workers"
import {
  FugueDoc,
  SyncRoom,
  chunkOps,
  parseFugueOp,
  parseFugueOps,
  type FugueOp,
} from "fugue-lemmascript"
import {
  COCOUNT_ROOM_OPTIONS,
  sanitizeRoomId,
  type CocountServerMessage,
} from "../shared/protocol.js"

export interface Env {
  ASSETS: Fetcher
  ROOMS: DurableObjectNamespace<CocountRoom>
}

interface SocketAttachment {
  sid: string
  roomId: string
}

const LEGACY_KV_KEY = "fugue_doc_v1"
const BATCH_ROW_CHUNK_SIZE = 2_000

export class CocountRoom extends DurableObject<Env> {
  private room: SyncRoom | null = null
  private loading: Promise<SyncRoom> | null = null
  private schemaReady = false

  private ensureSchema(): void {
    if (this.schemaReady) return
    // Store one row per persisted op batch WITHOUT AUTOINCREMENT (1 SQLite row write per message,
    // avoiding both per-op write amplification and sqlite_sequence overhead on the Free plan).
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS fugue_batches (
        seq INTEGER PRIMARY KEY,
        ops_json TEXT NOT NULL
      )
    `)
    this.schemaReady = true
  }

  private appendBatchRows(ops: FugueOp[]): void {
    if (ops.length === 0) return
    this.ensureSchema()
    const chunks = chunkOps(ops, BATCH_ROW_CHUNK_SIZE)
    this.ctx.storage.transactionSync(() => {
      for (const batch of chunks) {
        this.ctx.storage.sql.exec(
          "INSERT INTO fugue_batches (ops_json) VALUES (?)",
          JSON.stringify(batch),
        )
      }
    })
  }

  private hasLegacyOpsTable(): boolean {
    const rows = this.ctx.storage.sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'fugue_ops'",
      )
      .toArray()
    return rows.length > 0
  }

  private async ensureRoom(roomId: string): Promise<SyncRoom> {
    if (this.room) return this.room
    if (!this.loading) {
      this.loading = (async () => {
        this.ensureSchema()
        const batches: FugueOp[][] = []

        // 1. Backward compatibility: read any legacy row-per-op `fugue_ops` rows first
        if (this.hasLegacyOpsTable()) {
          const legacyRows = this.ctx.storage.sql
            .exec<{ op_json: string }>("SELECT op_json FROM fugue_ops ORDER BY seq ASC")
            .toArray()
          const legacyOps: FugueOp[] = []
          for (const row of legacyRows) {
            try {
              const op = parseFugueOp(JSON.parse(row.op_json), { allowLegacySurrogate: true })
              if (op) legacyOps.push(op)
            } catch {
              // Skip any corrupt row rather than losing the entire room
            }
          }
          if (legacyOps.length > 0) batches.push(legacyOps)
        }

        // 2. Read current row-per-batch `fugue_batches` rows
        const batchRows = this.ctx.storage.sql
          .exec<{ ops_json: string }>("SELECT ops_json FROM fugue_batches ORDER BY seq ASC")
          .toArray()
        for (const row of batchRows) {
          try {
            const ops = parseFugueOps(JSON.parse(row.ops_json), {
              maxOps: 500_000,
              allowLegacySurrogate: true,
            })
            if (ops && ops.length > 0) batches.push(ops)
          } catch {
            // Skip any corrupt row rather than losing the entire room
          }
        }

        // 3. One-time migration from legacy single-value KV snapshot if SQLite is empty
        if (batches.length === 0) {
          const legacySaved = await this.ctx.storage.get<string>(LEGACY_KV_KEY)
          if (legacySaved) {
            try {
              const legacyDoc = FugueDoc.load(legacySaved, 1)
              const opLog = legacyDoc.getOpLog()
              if (opLog.length > 0) {
                this.appendBatchRows(opLog)
                batches.push(opLog)
              }
              await this.ctx.storage.delete(LEGACY_KV_KEY)
            } catch {
              // Ignore corrupt legacy KV snapshot
            }
          }
        }

        const room = SyncRoom.fromOpBatches(batches, {
          roomId,
          ...COCOUNT_ROOM_OPTIONS,
        })

        // Re-register any already-accepted hibernated WebSockets seamlessly on wakeup
        for (const ws of this.activeSockets()) {
          const att = this.readAttachment(ws)
          if (att) room.connect(att.sid)
        }

        this.room = room
        return room
      })().catch((err) => {
        this.loading = null
        throw err
      })
    }
    return this.loading
  }

  private readAttachment(ws: WebSocket): SocketAttachment | null {
    try {
      const raw = ws.deserializeAttachment() as Partial<SocketAttachment> | null
      if (raw && typeof raw.sid === "string" && raw.sid.length > 0 && typeof raw.roomId === "string" && raw.roomId.length > 0) {
        return { sid: raw.sid, roomId: raw.roomId }
      }
    } catch {
      // Ignore malformed attachment
    }
    return null
  }

  private activeSockets(exclude?: WebSocket): WebSocket[] {
    return this.ctx.getWebSockets().filter((ws) => {
      if (ws === exclude) return false
      return ws.readyState !== WebSocket.CLOSING && ws.readyState !== WebSocket.CLOSED
    })
  }

  private sendWs(ws: WebSocket, msg: CocountServerMessage): void {
    try {
      ws.send(JSON.stringify(msg))
    } catch {
      // Closed socket will be cleaned up by webSocketClose / webSocketError
    }
  }

  private broadcast(msg: CocountServerMessage, exclude?: WebSocket): void {
    const payload = JSON.stringify(msg)
    for (const ws of this.activeSockets(exclude)) {
      try {
        ws.send(payload)
      } catch {
        // Closed socket will be cleaned up by webSocketClose / webSocketError
      }
    }
  }

  private broadcastPeerCount(exclude?: WebSocket): void {
    const sockets = this.activeSockets(exclude)
    const payload = JSON.stringify({
      type: "peers",
      peers: sockets.length,
    } satisfies CocountServerMessage)
    for (const ws of sockets) {
      try {
        ws.send(payload)
      } catch {
        // Closed socket will be cleaned up by webSocketClose / webSocketError
      }
    }
  }

  private closeSocket(ws: WebSocket, code: number, reason: string): void {
    const att = this.readAttachment(ws)
    if (att && this.room) {
      this.room.disconnect(att.sid)
    }
    try {
      ws.close(code, reason)
    } catch {
      // Already closed
    }
  }

  async fetch(request: Request): Promise<Response> {
    const upgrade = request.headers.get("Upgrade")
    if (!upgrade || upgrade.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 })
    }

    const url = new URL(request.url)
    const wsMatch = url.pathname.match(/^\/api\/room\/([^/]+)\/ws$/)
    const roomId = wsMatch ? sanitizeRoomId(decodeURIComponent(wsMatch[1])) : "default"

    const room = await this.ensureRoom(roomId)

    const pair = new WebSocketPair()
    const [client, server] = Object.values(pair)
    const sid = crypto.randomUUID()
    server.serializeAttachment({ sid, roomId } satisfies SocketAttachment)
    this.ctx.acceptWebSocket(server)
    room.connect(sid)

    this.broadcastPeerCount()
    return new Response(null, { status: 101, webSocket: client })
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") return
    const att = this.readAttachment(ws)
    if (!att) {
      this.closeSocket(ws, 1011, "missing session")
      return
    }

    let raw: unknown
    try {
      raw = JSON.parse(message)
    } catch {
      return
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return
    const rec = raw as Record<string, unknown>

    const room = await this.ensureRoom(att.roomId)
    room.connect(att.sid)

    if (rec.type === "hello") {
      const res = room.handleHello(att.sid, rec)
      if (!res.ok) {
        this.sendWs(ws, {
          type: "error",
          message: `Sync handshake failed (${res.reason}).`,
        })
        this.closeSocket(ws, 1008, res.reason)
        return
      }
      this.sendWs(ws, res.welcome)
      this.sendWs(ws, { type: "peers", peers: this.activeSockets().length })
      return
    }

    if (rec.type === "ops") {
      const res = await room.handleOpsAsync(att.sid, rec.ops, async (newlyApplied) => {
        this.appendBatchRows(newlyApplied)
      })
      if (res.ok) {
        this.sendWs(ws, res.ack)
        if (res.broadcast) {
          this.broadcast(res.broadcast, ws)
        }
      } else if (res.rejected) {
        this.sendWs(ws, res.rejected)
      } else if (res.shouldCloseSocket) {
        const detail =
          res.saveError instanceof Error
            ? res.saveError.message
            : res.reason ?? "storage error"
        console.error("CocountRoom storage/session error:", detail)
        this.sendWs(ws, {
          type: "error",
          message: "Could not save your edit — reconnecting to retry.",
        })
        // Close with 1011 so the client reconnects, resyncs, and resends unacked ops!
        this.closeSocket(ws, 1011, "save failed")
        this.broadcastPeerCount(ws)
      }
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    this.closeSocket(ws, 1000, "closed")
    this.broadcastPeerCount(ws)
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.closeSocket(ws, 1011, "error")
    this.broadcastPeerCount(ws)
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)

    const wsMatch = url.pathname.match(/^\/api\/room\/([^/]+)\/ws$/)
    if (wsMatch) {
      const roomId = sanitizeRoomId(decodeURIComponent(wsMatch[1]))
      const stub = env.ROOMS.get(env.ROOMS.idFromName(roomId))
      return stub.fetch(request)
    }

    if (url.pathname === "/api/health") {
      return Response.json({ ok: true, service: "cocount-lemmascript" })
    }

    return env.ASSETS.fetch(request)
  },
}
