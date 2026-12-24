import {
  FugueDoc,
  applyTextDiff,
  type CursorAnchor,
  type FugueOp,
} from "fugue-lemmascript"
import type { ClientMessage, ServerMessage, TabMessage } from "../shared/protocol.js"

export type ConnectionStatus = "connecting" | "online" | "offline"

export interface RoomClientCallbacks {
  /** Fired right BEFORE remote ops are integrated (ideal for capturing CursorAnchors). */
  onBeforeRemoteApply?: (doc: FugueDoc) => void
  /**
   * Fired right AFTER remote ops are processed.
   * `textChanged` is true only when visible document text actually changed; when false
   * (e.g., duplicate ops arriving over both BroadcastChannel and WebSocket), callers must
   * discard any captured cursor anchor so it does not hijack the next local keystroke.
   */
  onAfterRemoteApply?: (doc: FugueDoc, textChanged: boolean) => void
  /** Fired on any text, peer count, error, or connection status change. */
  onChange: () => void
  /** Fired when the server rejects or fails to persist an edit. */
  onError?: (message: string) => void
}

/**
 * Compute a tombstone-safe `CursorAnchor` for the caret after a local `undo()` or `redo()`.
 * - For re-inserted ops (undo of delete / redo of insert): places caret right after the restored run.
 * - For deleted ops (undo of insert / redo of delete): places caret at the deletion point.
 */
export function anchorAfterLocalOps(doc: FugueDoc, ops: FugueOp[]): CursorAnchor | null {
  if (ops.length === 0) return null
  let bestAnchor: CursorAnchor | null = null
  let bestOffset = -1
  let isInsertBatch = false

  for (const op of ops) {
    if (op.tag === "insert") {
      isInsertBatch = true
      const anchor: CursorAnchor = { id: op.id, bias: "right" }
      const offset = doc.resolveAnchor(anchor)
      if (bestAnchor === null || offset > bestOffset) {
        bestAnchor = anchor
        bestOffset = offset
      }
    }
  }
  if (isInsertBatch && bestAnchor) return bestAnchor

  for (const op of ops) {
    if (op.tag === "delete") {
      const anchor: CursorAnchor = { id: op.target, bias: "left" }
      const offset = doc.resolveAnchor(anchor)
      if (bestAnchor === null || offset < bestOffset) {
        bestAnchor = anchor
        bestOffset = offset
      }
    }
  }
  return bestAnchor
}

function randomClientReplicaId(): number {
  // Reserve replicaId 1 for the Durable Object sentinel; clients use 100,000..999,999,999
  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    const buf = new Uint32Array(1)
    crypto.getRandomValues(buf)
    return 100_000 + (buf[0] % 899_999_999)
  }
  return Math.floor(100_000 + Math.random() * 899_999_999)
}

function storageKey(roomId: string): string {
  return `cocount:v1:room:${roomId}`
}

export class RoomClient {
  readonly roomId: string
  readonly doc: FugueDoc
  status: ConnectionStatus = "connecting"
  peers = 1
  error: string | null = null
  storageWarning: string | null = null

  private callbacks: RoomClientCallbacks
  private ws: WebSocket | null = null
  private bc: BroadcastChannel | null = null
  private reconnectTimer: number | null = null
  private closed = false
  private localTabPeers = new Set<number>()
  private wsPeers = 0
  private undoGroupSizes: number[] = []
  private redoGroupSizes: number[] = []
  private unsubDoc: () => void
  private handlePageHide: (() => void) | null = null

  constructor(roomId: string, callbacks: RoomClientCallbacks) {
    this.roomId = roomId
    this.callbacks = callbacks

    const replicaId = randomClientReplicaId()
    const saved = typeof localStorage !== "undefined" ? localStorage.getItem(storageKey(roomId)) : null
    if (saved) {
      try {
        this.doc = FugueDoc.load(saved, replicaId)
      } catch {
        this.doc = new FugueDoc(replicaId)
      }
    } else {
      this.doc = new FugueDoc(replicaId)
    }

    this.unsubDoc = this.doc.subscribe(() => {
      this.persist()
      this.callbacks.onChange()
    })

    this.setupBroadcastChannel()
    this.connectWebSocket()
  }

  private persist(): void {
    if (typeof localStorage === "undefined") return
    try {
      localStorage.setItem(storageKey(this.roomId), this.doc.save())
      if (this.storageWarning !== null) {
        this.storageWarning = null
      }
    } catch {
      this.storageWarning =
        "Browser offline storage is full (~5 MB) — edits still sync online, but won't be cached locally."
    }
  }

  clearNotice(): void {
    this.error = null
    this.storageWarning = null
    this.callbacks.onChange()
  }

  private updatePeerCount(): void {
    if (this.status === "online" && this.wsPeers > 0) {
      this.peers = this.wsPeers
    } else {
      this.peers = 1 + this.localTabPeers.size
    }
  }

  private applyRemoteWithHooks(ops: FugueOp[]): void {
    if (ops.length === 0) return
    const prevText = this.doc.toString()
    this.callbacks.onBeforeRemoteApply?.(this.doc)
    const { applied } = this.doc.applyRemoteOps(ops)
    const textChanged = applied > 0 && this.doc.toString() !== prevText
    this.callbacks.onAfterRemoteApply?.(this.doc, textChanged)
  }

  private sendTabBye(): void {
    if (!this.bc) return
    try {
      this.bc.postMessage({
        type: "bye",
        from: this.doc.replicaId,
      } satisfies TabMessage)
    } catch {
      // Channel already closed
    }
  }

  private setupBroadcastChannel(): void {
    if (typeof BroadcastChannel === "undefined") return
    const bc = new BroadcastChannel(`cocount-v1-${this.roomId}`)
    this.bc = bc

    bc.onmessage = (ev: MessageEvent<TabMessage>) => {
      const msg = ev.data
      if (!msg || typeof msg !== "object" || msg.from === this.doc.replicaId) return

      if (msg.type === "bye") {
        this.localTabPeers.delete(msg.from)
        this.updatePeerCount()
        this.callbacks.onChange()
        return
      }

      this.localTabPeers.add(msg.from)
      this.updatePeerCount()

      if (msg.type === "ops") {
        this.applyRemoteWithHooks(msg.ops)
      } else if (msg.type === "sync-req") {
        const delta = this.doc.exportDelta(msg.state)
        bc.postMessage({
          type: "sync-res",
          from: this.doc.replicaId,
          to: msg.from,
          ops: delta,
        } satisfies TabMessage)
      } else if (msg.type === "sync-res" && msg.to === this.doc.replicaId) {
        this.applyRemoteWithHooks(msg.ops)
      }
      this.callbacks.onChange()
    }

    if (typeof window !== "undefined") {
      this.handlePageHide = () => {
        this.sendTabBye()
      }
      window.addEventListener("pagehide", this.handlePageHide)
    }

    bc.postMessage({
      type: "sync-req",
      from: this.doc.replicaId,
      state: this.doc.getSyncState(),
    } satisfies TabMessage)
  }

  private wsUrl(): string {
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:"
    return `${proto}//${window.location.host}/api/room/${encodeURIComponent(this.roomId)}/ws`
  }

  private sendWs(msg: ClientMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg))
    }
  }

  private connectWebSocket(): void {
    if (this.closed || typeof WebSocket === "undefined") return
    this.status = "connecting"
    this.callbacks.onChange()

    let ws: WebSocket
    try {
      ws = new WebSocket(this.wsUrl())
    } catch {
      this.scheduleReconnect()
      return
    }
    this.ws = ws

    ws.onopen = () => {
      if (this.closed) {
        ws.close()
        return
      }
      this.status = "online"
      this.sendWs({
        type: "hello",
        replicaId: this.doc.replicaId,
        state: this.doc.getSyncState(),
      })
      this.callbacks.onChange()
    }

    ws.onmessage = (ev) => {
      if (typeof ev.data !== "string") return
      let msg: ServerMessage
      try {
        msg = JSON.parse(ev.data) as ServerMessage
      } catch {
        return
      }

      if (msg.type === "sync") {
        this.wsPeers = msg.peers
        this.updatePeerCount()
        this.applyRemoteWithHooks(msg.ops)
        // Push back any offline edits that the Durable Object is missing
        const missingForServer = this.doc.exportDelta(msg.state)
        if (missingForServer.length > 0) {
          this.sendWs({
            type: "delta",
            replicaId: this.doc.replicaId,
            ops: missingForServer,
          })
        }
        this.callbacks.onChange()
      } else if (msg.type === "ops") {
        if (msg.from !== this.doc.replicaId) {
          this.applyRemoteWithHooks(msg.ops)
        }
      } else if (msg.type === "peers") {
        this.wsPeers = msg.peers
        this.updatePeerCount()
        this.callbacks.onChange()
      } else if (msg.type === "error") {
        this.error = msg.message
        this.callbacks.onError?.(msg.message)
        this.callbacks.onChange()
      }
    }

    ws.onclose = () => {
      if (this.ws === ws) this.ws = null
      this.wsPeers = 0
      if (!this.closed) {
        this.status = "offline"
        this.updatePeerCount()
        this.callbacks.onChange()
        this.scheduleReconnect()
      }
    }

    ws.onerror = () => {
      ws.close()
    }
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer !== null) return
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null
      this.connectWebSocket()
    }, 2000)
  }

  private emitLocalOps(ops: FugueOp[]): void {
    if (ops.length === 0) return
    this.sendWs({
      type: "ops",
      replicaId: this.doc.replicaId,
      ops,
    })
    if (this.bc) {
      this.bc.postMessage({
        type: "ops",
        from: this.doc.replicaId,
        ops,
      } satisfies TabMessage)
    }
  }

  /** Apply a controlled textarea value change as minimal Fugue CRDT ops. */
  applyText(nextText: string): FugueOp[] {
    const ops = applyTextDiff(this.doc, nextText)
    if (ops.length > 0) {
      const hasDelete = ops.some((o) => o.tag === "delete")
      const hasInsert = ops.some((o) => o.tag === "insert")
      // Selection replacements emit delete + insert (2 FugueDoc undo entries);
      // group them so a single Cmd+Z undoes the whole replacement atomically.
      this.undoGroupSizes.push(hasDelete && hasInsert ? 2 : 1)
      this.redoGroupSizes = []
    }
    this.emitLocalOps(ops)
    return ops
  }

  /** Local-only collaborative undo (reverts this peer's last edit atomically). */
  undo(): FugueOp[] {
    const count = this.undoGroupSizes.pop() ?? 1
    const allOps: FugueOp[] = []
    let undoneSteps = 0
    for (let i = 0; i < count; i++) {
      const ops = this.doc.undo()
      if (ops.length === 0) break
      allOps.push(...ops)
      undoneSteps += 1
    }
    if (undoneSteps > 0) {
      this.redoGroupSizes.push(undoneSteps)
    }
    this.emitLocalOps(allOps)
    return allOps
  }

  /** Local-only collaborative redo (reapplies this peer's last undone edit atomically). */
  redo(): FugueOp[] {
    const count = this.redoGroupSizes.pop() ?? 1
    const allOps: FugueOp[] = []
    let redoneSteps = 0
    for (let i = 0; i < count; i++) {
      const ops = this.doc.redo()
      if (ops.length === 0) break
      allOps.push(...ops)
      redoneSteps += 1
    }
    if (redoneSteps > 0) {
      this.undoGroupSizes.push(redoneSteps)
    }
    this.emitLocalOps(allOps)
    return allOps
  }

  destroy(): void {
    this.closed = true
    this.unsubDoc()
    if (this.handlePageHide && typeof window !== "undefined") {
      window.removeEventListener("pagehide", this.handlePageHide)
      this.handlePageHide = null
    }
    this.sendTabBye()
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.ws) {
      this.ws.close()
      this.ws = null
    }
    if (this.bc) {
      this.bc.close()
      this.bc = null
    }
  }
}
