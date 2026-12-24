import { FugueDoc, type FugueOp } from "fugue-lemmascript"
import { parseClientMessage, type ClientMessage, type ServerMessage } from "./protocol.js"

export interface HubAction {
  /** Message to send back only to the sender socket. */
  reply?: ServerMessage
  /** Message to broadcast to all *other* open sockets in the room. */
  broadcast?: ServerMessage
  /** Newly integrated ops to append as individual SQLite rows. */
  persistedOps?: FugueOp[]
  /** True when the room's FugueDoc integrated new ops and should be persisted. */
  dirty: boolean
}

const SERVER_REPLICA_ID = 1

/**
 * Pure, runtime-agnostic room sync engine shared by the Cloudflare Durable Object
 * (`worker/index.ts`) and the local unit test suite (`test/cocount.test.ts`).
 */
export class RoomHub {
  private doc: FugueDoc

  constructor(savedSnapshot?: string | null) {
    this.doc = savedSnapshot ? FugueDoc.load(savedSnapshot, SERVER_REPLICA_ID) : new FugueDoc(SERVER_REPLICA_ID)
  }

  static fromOps(ops: FugueOp[]): RoomHub {
    const hub = new RoomHub()
    if (ops.length > 0) {
      hub.doc.applyRemoteOps(ops)
    }
    return hub
  }

  getDoc(): FugueDoc {
    return this.doc
  }

  save(): string {
    return this.doc.save()
  }

  handleMessage(rawMsg: ClientMessage | unknown, peerCount: number): HubAction {
    const msg = parseClientMessage(rawMsg)
    if (!msg) return { dirty: false }

    if (msg.type === "hello") {
      const missingForClient = this.doc.exportDelta(msg.state)
      return {
        reply: {
          type: "sync",
          ops: missingForClient,
          state: this.doc.getSyncState(),
          peers: peerCount,
        },
        dirty: false,
      }
    }

    if (msg.type === "ops" || msg.type === "delta") {
      if (msg.ops.length === 0) return { dirty: false }
      const before = this.doc.getSyncState()
      const { applied } = this.doc.applyRemoteOps(msg.ops)
      if (applied === 0) {
        return { dirty: false }
      }
      // Forward only the newly integrated causal ops (or the incoming batch) to peers
      const deltaForPeers: FugueOp[] = this.doc.exportDelta(before)
      const toBroadcast = deltaForPeers.length > 0 ? deltaForPeers : msg.ops
      return {
        broadcast: {
          type: "ops",
          from: msg.replicaId,
          ops: toBroadcast,
        },
        persistedOps: toBroadcast,
        dirty: true,
      }
    }

    return { dirty: false }
  }
}
