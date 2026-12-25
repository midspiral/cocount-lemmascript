import { DurableObject } from "cloudflare:workers"
import { type SyncRoom } from "fugue-lemmascript"
import {
  sanitizeRoomId,
  type CocountServerMessage,
} from "../shared/protocol.js"
import {
  appendCocountBatchRows,
  loadAndMigrateCocountRoom,
} from "./storage.js"

export interface Env {
  ASSETS: Fetcher
  ROOMS: DurableObjectNamespace<CocountRoom>
}

interface SocketAttachment {
  sid: string
  roomId: string
}

export class CocountRoom extends DurableObject<Env> {
  private room: SyncRoom | null = null
  private loading: Promise<SyncRoom> | null = null

  private async ensureRoom(roomId: string): Promise<SyncRoom> {
    if (this.room) return this.room
    if (!this.loading) {
      this.loading = (async () => {
        const room = await loadAndMigrateCocountRoom(roomId, this.ctx.storage)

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

    let room: SyncRoom
    try {
      room = await this.ensureRoom(roomId)
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      console.error("CocountRoom failed to load storage:", detail)
      return new Response("Failed to load room state from durable storage.", { status: 500 })
    }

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

    let room: SyncRoom
    try {
      room = await this.ensureRoom(att.roomId)
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      console.error("CocountRoom failed to load storage:", detail)
      this.sendWs(ws, {
        type: "error",
        message: "Could not load room storage — reconnecting to retry.",
      })
      this.closeSocket(ws, 1011, "load failed")
      return
    }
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
        appendCocountBatchRows(this.ctx.storage, newlyApplied)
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
