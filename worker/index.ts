import { DurableObject } from "cloudflare:workers"
import { parseClientMessage, sanitizeRoomId, type ServerMessage } from "../shared/protocol.js"
import { RoomHub } from "../shared/room_hub.js"

export interface Env {
  ASSETS: Fetcher
  ROOMS: DurableObjectNamespace<CocountRoom>
}

const STORAGE_KEY = "fugue_doc_v1"

export class CocountRoom extends DurableObject<Env> {
  private hub: RoomHub | null = null
  private loading: Promise<RoomHub> | null = null

  private async ensureHub(): Promise<RoomHub> {
    if (this.hub) return this.hub
    if (!this.loading) {
      this.loading = (async () => {
        const saved = await this.ctx.storage.get<string>(STORAGE_KEY)
        const hub = new RoomHub(saved)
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
      await this.ctx.storage.put(STORAGE_KEY, hub.save())
    }
    if (action.reply) {
      try {
        ws.send(JSON.stringify(action.reply))
      } catch {
        // Ignore broken socket
      }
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
