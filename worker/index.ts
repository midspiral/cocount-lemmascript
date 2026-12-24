import { DurableObject } from "cloudflare:workers"
import type { FugueOp } from "fugue-lemmascript"
import { parseClientMessage, parseFugueOp, sanitizeRoomId, type ServerMessage } from "../shared/protocol.js"
import { RoomHub } from "../shared/room_hub.js"

export interface Env {
  ASSETS: Fetcher
  ROOMS: DurableObjectNamespace<CocountRoom>
}

const LEGACY_STORAGE_KEY = "fugue_doc_v1"

export class CocountRoom extends DurableObject<Env> {
  private hub: RoomHub | null = null
  private loading: Promise<RoomHub> | null = null
  private schemaReady = false

  private ensureSchema(): void {
    if (this.schemaReady) return
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS fugue_ops (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        op_json TEXT NOT NULL
      )
    `)
    this.schemaReady = true
  }

  private appendOpRows(ops: FugueOp[]): void {
    if (ops.length === 0) return
    this.ensureSchema()
    this.ctx.storage.transactionSync(() => {
      for (const op of ops) {
        this.ctx.storage.sql.exec(
          "INSERT INTO fugue_ops (op_json) VALUES (?)",
          JSON.stringify(op),
        )
      }
    })
  }

  private async ensureHub(): Promise<RoomHub> {
    if (this.hub) return this.hub
    if (!this.loading) {
      this.loading = (async () => {
        this.ensureSchema()
        const rows = this.ctx.storage.sql
          .exec<{ op_json: string }>("SELECT op_json FROM fugue_ops ORDER BY seq ASC")
          .toArray()

        if (rows.length > 0) {
          const ops: FugueOp[] = []
          for (const row of rows) {
            try {
              const op = parseFugueOp(JSON.parse(row.op_json))
              if (op) ops.push(op)
            } catch {
              // Skip any corrupt row rather than losing the entire room
            }
          }
          const hub = RoomHub.fromOps(ops)
          this.hub = hub
          return hub
        }

        // One-time migration from legacy single-value KV snapshot to row-per-op SQLite storage
        const legacySaved = await this.ctx.storage.get<string>(LEGACY_STORAGE_KEY)
        if (legacySaved) {
          const hub = new RoomHub(legacySaved)
          const opLog = hub.getDoc().getOpLog()
          if (opLog.length > 0) {
            this.appendOpRows(opLog)
          }
          await this.ctx.storage.delete(LEGACY_STORAGE_KEY)
          this.hub = hub
          return hub
        }

        const hub = new RoomHub()
        this.hub = hub
        return hub
      })()
    }
    return this.loading
  }

  private activeSockets(exclude?: WebSocket): WebSocket[] {
    return this.ctx.getWebSockets().filter((ws) => {
      if (ws === exclude) return false
      return ws.readyState !== WebSocket.CLOSING && ws.readyState !== WebSocket.CLOSED
    })
  }

  private sendWs(ws: WebSocket, msg: ServerMessage): void {
    try {
      ws.send(JSON.stringify(msg))
    } catch {
      // Closed socket will be cleaned up by webSocketClose / webSocketError
    }
  }

  private broadcast(msg: ServerMessage, exclude?: WebSocket): void {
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
    const payload = JSON.stringify({ type: "peers", peers: sockets.length } satisfies ServerMessage)
    for (const ws of sockets) {
      try {
        ws.send(payload)
      } catch {
        // Closed socket will be cleaned up by webSocketClose / webSocketError
      }
    }
  }

  async fetch(request: Request): Promise<Response> {
    const upgrade = request.headers.get("Upgrade")
    if (!upgrade || upgrade.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 })
    }

    await this.ensureHub()

    const pair = new WebSocketPair()
    const [client, server] = Object.values(pair)
    this.ctx.acceptWebSocket(server)

    this.broadcastPeerCount()
    return new Response(null, { status: 101, webSocket: client })
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") return
    let raw: unknown
    try {
      raw = JSON.parse(message)
    } catch {
      return
    }
    const parsed = parseClientMessage(raw)
    if (!parsed) return

    const hub = await this.ensureHub()
    const peers = this.activeSockets().length
    const action = hub.handleMessage(parsed, peers)

    if (action.dirty) {
      const toPersist = action.persistedOps ?? []
      try {
        this.appendOpRows(toPersist)
      } catch (err) {
        // Reset in-memory hub so it reloads strictly from durable SQLite on next message
        this.hub = null
        this.loading = null
        const detail = err instanceof Error ? err.message : "storage error"
        console.error("CocountRoom storage error:", detail)
        this.sendWs(ws, {
          type: "error",
          message: "Could not save your edit — room storage limit reached.",
        })
        return
      }
    }
    if (action.reply) {
      this.sendWs(ws, action.reply)
    }
    if (action.broadcast) {
      this.broadcast(action.broadcast, ws)
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    try {
      ws.close(1000, "closed")
    } catch {
      // Already closed
    }
    this.broadcastPeerCount(ws)
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    try {
      ws.close(1011, "error")
    } catch {
      // Already closed
    }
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
