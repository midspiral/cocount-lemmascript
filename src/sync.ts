import {
  FugueDoc,
  SyncClient,
  coalesceNextWireBatch,
  encodePackedLog,
  packLog,
  parsePackedLog,
  parseSpanSyncState,
  unpackLog,
  type CursorAnchor,
  type FugueOp,
  type SyncClientMessage,
  type SyncRejectedMessage,
  type SyncWelcomeMessage,
  type TextEditHint,
  type WirePackedOp,
} from "fugue-lemmascript"
import {
  COCODE_MAX_SYNC_STATE_ENTRIES,
  COCODE_MAX_WIRE_OPS,
  parseCocodeServerMessage,
  type TabMessage,
} from "../shared/protocol.js"
import type { TextChange } from "./editor.js"

type LocalEdit = ReturnType<SyncClient["replace"]> & { caretAnchor?: CursorAnchor | null }

export type ConnectionStatus = "connecting" | "online" | "offline"
export type DisplayConnectionStatus = "connecting" | "syncing" | "online" | "offline"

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
  /** Optional ack/handshake timeout in ms (defaults to 12,000 ms). */
  ackTimeoutMs?: number
}

const INITIAL_RECONNECT_DELAY_MS = 500
const MAX_RECONNECT_DELAY_MS = 15_000
const DEFAULT_ACK_TIMEOUT_MS = 12_000

/** Fresh `v0.3` localStorage namespace for compressed `SyncClient` version-6 snapshots. */
export function storageKey(roomId: string): string {
  return `cocode:v3:room:${roomId}`
}

function loadSyncClientForRoom(roomId: string): SyncClient {
  if (typeof localStorage === "undefined") {
    return new SyncClient({ roomId })
  }
  const saved = localStorage.getItem(storageKey(roomId))
  if (!saved) return new SyncClient({ roomId })

  try {
    return SyncClient.load(saved, { roomId, maxOps: COCODE_MAX_WIRE_OPS })
  } catch {
    return new SyncClient({ roomId })
  }
}

export class RoomClient {
  readonly roomId: string
  readonly sync: SyncClient
  status: ConnectionStatus = "connecting"
  peers = 1
  error: string | null = null
  storageWarning: string | null = null

  private callbacks: RoomClientCallbacks
  private ws: WebSocket | null = null
  private bc: BroadcastChannel | null = null
  private reconnectTimer: number | null = null
  private reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS
  private closed = false
  private composing = false
  private deferredWelcome: SyncWelcomeMessage | null = null
  private deferredWsOps: WirePackedOp[][] = []
  private deferredBcOps: FugueOp[][] = []
  private deferredRejects: SyncRejectedMessage[] = []
  private outboundChunks: WirePackedOp[][] = []
  private chunkInFlight = false
  private ackTimer: ReturnType<typeof setTimeout> | null = null
  private readonly ackTimeoutMs: number
  private storageWarningDismissed = false
  private localTabPeers = new Set<number>()
  private wsPeers = 0
  // Fugue records one undo entry per replacement. A block indent has one per line.
  private undoSizes: number[] = []
  private redoSizes: number[] = []
  private grouping = false
  private unsubSync: () => void
  private handlePageHide: (() => void) | null = null

  constructor(roomId: string, callbacks: RoomClientCallbacks) {
    this.roomId = roomId
    this.callbacks = callbacks
    this.ackTimeoutMs = callbacks.ackTimeoutMs ?? DEFAULT_ACK_TIMEOUT_MS
    this.sync = loadSyncClientForRoom(roomId)

    this.unsubSync = this.sync.subscribe(() => {
      if (this.grouping) return
      this.persist()
      this.callbacks.onChange()
    })

    this.setupBroadcastChannel()
    this.connectWebSocket()
  }

  get doc(): FugueDoc {
    return this.sync.getDoc()
  }

  get rejectedRecoveryText(): string {
    return this.sync.getRejectedRecoveryText()
  }

  get hasUnsynced(): boolean {
    return this.sync.hasUnsyncedOps() || this.chunkInFlight || this.outboundChunks.length > 0
  }

  get displayStatus(): DisplayConnectionStatus {
    if (this.status === "online" && this.hasUnsynced) return "syncing"
    return this.status
  }

  private persist(): void {
    if (typeof localStorage === "undefined") return
    try {
      localStorage.setItem(storageKey(this.roomId), this.sync.save())
      if (this.storageWarning !== null || this.storageWarningDismissed) {
        this.storageWarning = null
        this.storageWarningDismissed = false
      }
    } catch {
      if (!this.storageWarningDismissed) {
        this.storageWarning =
          "Browser offline storage is full (~5 MB) — edits still sync online, but won't be cached locally."
      }
    }
  }

  clearNotice(): void {
    this.error = null
    if (this.storageWarning !== null) {
      this.storageWarning = null
      this.storageWarningDismissed = true
    }
    this.sync.clearRejectedRecoveryText()
    this.callbacks.onChange()
  }

  private updatePeerCount(): void {
    if (this.status === "online" && this.wsPeers > 0) {
      this.peers = this.wsPeers
    } else {
      this.peers = 1 + this.localTabPeers.size
    }
  }

  private applyRemoteWithHooks(apply: () => boolean): void {
    const doc = this.doc
    const prevText = doc.toString()
    this.callbacks.onBeforeRemoteApply?.(doc)
    const mutated = apply()
    const afterDoc = this.doc
    if (doc !== afterDoc) {
      // A rejected edit can replace the entire document, including Fugue's undo stacks.
      this.undoSizes = []
      this.redoSizes = []
    }
    const textChanged = mutated && afterDoc.toString() !== prevText
    this.callbacks.onAfterRemoteApply?.(afterDoc, textChanged)
  }

  /**
   * Hold incoming remote edits while an IME composition (e.g. CJK / mobile keyboard)
   * is active so mid-composition DOM flushes never corrupt preedit text (`ni你好`).
   */
  setComposing(composing: boolean): void {
    if (this.composing === composing) return
    this.composing = composing
    if (!composing) {
      this.flushDeferredRemote()
    }
  }

  private flushDeferredRemote(): void {
    if (this.deferredWelcome) {
      const msg = this.deferredWelcome
      this.deferredWelcome = null
      this.handleWelcome(msg)
    }
    if (this.deferredWsOps.length > 0) {
      const batches = this.deferredWsOps
      this.deferredWsOps = []
      for (const ops of batches) {
        this.applyServerOps(ops)
      }
    }
    if (this.deferredBcOps.length > 0) {
      const batches = this.deferredBcOps
      this.deferredBcOps = []
      for (const batch of batches) {
        this.applyBroadcastOps(batch)
      }
    }
    if (this.deferredRejects.length > 0) {
      const rejects = this.deferredRejects
      this.deferredRejects = []
      for (const msg of rejects) {
        this.handleRejected(msg)
      }
    }
  }

  private clearAckTimeout(): void {
    if (this.ackTimer !== null) {
      clearTimeout(this.ackTimer)
      this.ackTimer = null
    }
  }

  private startAckTimeout(ws: WebSocket): void {
    this.clearAckTimeout()
    if (this.closed || this.ackTimeoutMs <= 0) return
    this.ackTimer = setTimeout(() => {
      this.ackTimer = null
      if (this.closed || this.ws !== ws) return
      // Silently dead/half-open link: close so onclose transitions offline & reconnects
      try {
        ws.close()
      } catch {
        // ignore
      }
    }, this.ackTimeoutMs)
  }

  private enqueueOutboundChunks(chunks: WirePackedOp[][]): void {
    if (chunks.length === 0) return
    for (const chunk of chunks) {
      if (chunk.length > 0) this.outboundChunks.push(chunk)
    }
    this.pumpOutboundChunks()
  }

  private pumpOutboundChunks(): void {
    if (this.chunkInFlight || this.outboundChunks.length === 0) return
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return
    const maxOps = Math.min(1_000, this.sync.getServerMaxOpsPerMessage() ?? 1_000)
    const next = coalesceNextWireBatch(this.outboundChunks, maxOps)
    if (!next) return
    this.chunkInFlight = true
    this.sendWs({ type: "ops", ops: next })
    this.startAckTimeout(this.ws)
  }

  private resetOutboundChunks(): void {
    this.clearAckTimeout()
    this.outboundChunks = []
    this.chunkInFlight = false
  }

  private applyServerOps(ops: WirePackedOp[]): void {
    if (ops.length === 0) return
    let peerChunksToForward: WirePackedOp[][] = []
    this.applyRemoteWithHooks(() => {
      const res = this.sync.onRemoteOps(ops)
      peerChunksToForward = res.peerChunks
      return res.applied > 0
    })
    if (peerChunksToForward.length > 0) {
      this.enqueueOutboundChunks(peerChunksToForward)
    }
  }

  private applyBroadcastOps(ops: FugueOp[]): void {
    if (ops.length === 0) return
    let chunksToForward: WirePackedOp[][] = []
    this.applyRemoteWithHooks(() => {
      const res = this.sync.applyLocalPeerOps(this.roomId, ops)
      chunksToForward = res.chunks
      return res.applied > 0
    })
    if (chunksToForward.length > 0) {
      this.enqueueOutboundChunks(chunksToForward)
    }
  }

  private sendTabBye(): void {
    if (!this.bc) return
    try {
      this.bc.postMessage({
        type: "bye",
        roomId: this.roomId,
        from: this.sync.getReplicaId(),
      } satisfies TabMessage)
    } catch {
      // Channel already closed
    }
  }

  private setupBroadcastChannel(): void {
    if (typeof BroadcastChannel === "undefined") return
    const bc = new BroadcastChannel(`cocode-v3-${this.roomId}`)
    this.bc = bc

    bc.onmessage = (ev: MessageEvent<TabMessage>) => {
      const msg = ev.data
      if (
        !msg ||
        typeof msg !== "object" ||
        msg.roomId !== this.roomId ||
        msg.from === this.sync.getReplicaId()
      ) {
        return
      }

      if (msg.type === "bye") {
        this.localTabPeers.delete(msg.from)
        this.updatePeerCount()
        this.callbacks.onChange()
        return
      }

      this.localTabPeers.add(msg.from)
      this.updatePeerCount()

      if (msg.type === "ops") {
        const packed = parsePackedLog(msg.ops, { maxOps: COCODE_MAX_WIRE_OPS })
        if (packed && packed.length > 0) {
          const ops = unpackLog(packed)
          if (this.composing) this.deferredBcOps.push(ops)
          else this.applyBroadcastOps(ops)
        }
      } else if (msg.type === "sync-req") {
        const state = parseSpanSyncState(msg.state, {
          maxEntries: COCODE_MAX_SYNC_STATE_ENTRIES,
          maxLogicalIds: COCODE_MAX_SYNC_STATE_ENTRIES,
        })
        if (!state) return
        const packedDelta = this.doc.exportPackedDelta(state)
        bc.postMessage({
          type: "sync-res",
          roomId: this.roomId,
          from: this.sync.getReplicaId(),
          to: msg.from,
          ops: encodePackedLog(packedDelta),
        } satisfies TabMessage)
      } else if (msg.type === "sync-res" && msg.to === this.sync.getReplicaId()) {
        const packed = parsePackedLog(msg.ops, { maxOps: COCODE_MAX_WIRE_OPS })
        if (packed && packed.length > 0) {
          const ops = unpackLog(packed)
          if (this.composing) this.deferredBcOps.push(ops)
          else this.applyBroadcastOps(ops)
        }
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
      roomId: this.roomId,
      from: this.sync.getReplicaId(),
      state: this.doc.getSyncState(),
    } satisfies TabMessage)
  }

  private wsUrl(): string {
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:"
    return `${proto}//${window.location.host}/api/room/${encodeURIComponent(this.roomId)}/ws`
  }

  private sendWs(msg: SyncClientMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg))
    }
  }

  private handleWelcome(msg: SyncWelcomeMessage): void {
    let welcomeRes: ReturnType<SyncClient["onWelcome"]> | null = null
    this.applyRemoteWithHooks(() => {
      welcomeRes = this.sync.onWelcome(msg)
      return welcomeRes.mismatch === null
    })
    if (!welcomeRes) return
    const res = welcomeRes as ReturnType<SyncClient["onWelcome"]>

    if (res.mismatch) {
      this.status = "offline"
      this.error = `Room identity mismatch (${res.mismatch.reason}).`
      this.callbacks.onError?.(this.error)
      this.ws?.close()
      this.callbacks.onChange()
      return
    }

    this.status = "online"
    this.resetOutboundChunks()
    if (res.chunks.length === 0) {
      this.reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS
      this.error = null
    }
    this.updatePeerCount()
    this.enqueueOutboundChunks(res.chunks)
    this.callbacks.onChange()
  }

  private handleRejected(msg: SyncRejectedMessage): void {
    let rb: ReturnType<SyncClient["onRejected"]> | null = null
    this.applyRemoteWithHooks(() => {
      rb = this.sync.onRejected(msg)
      return !rb.ignored
    })
    if (!rb) return
    const res = rb as ReturnType<SyncClient["onRejected"]>
    if (!res.ignored) {
      this.resetOutboundChunks()
      this.error = `Edit rejected by server (${res.reason}).`
      this.callbacks.onError?.(this.error)
      this.sendWs(res.resyncHello)
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.startAckTimeout(this.ws)
      }
      this.callbacks.onChange()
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
      if (this.closed || this.ws !== ws) {
        ws.close()
        return
      }
      this.sendWs(this.sync.createHelloMessage())
      this.startAckTimeout(ws)
    }

    ws.onmessage = (ev) => {
      if (this.ws !== ws || typeof ev.data !== "string") return
      let raw: unknown
      try {
        raw = JSON.parse(ev.data)
      } catch {
        return
      }
      const msg = parseCocodeServerMessage(raw)
      if (!msg) {
        if (
          typeof raw === "object" &&
          raw !== null &&
          (raw as Record<string, unknown>).type === "welcome"
        ) {
          this.status = "offline"
          this.error = "Sync handshake failed: server welcome payload could not be parsed."
          this.callbacks.onError?.(this.error)
          this.ws?.close()
          this.callbacks.onChange()
        }
        return
      }

      if (msg.type === "welcome") {
        if (this.composing) {
          this.deferredWelcome = msg
        } else {
          this.handleWelcome(msg)
        }
      } else if (msg.type === "ops") {
        if (this.composing) {
          if (msg.ops.length > 0) this.deferredWsOps.push(msg.ops)
        } else {
          this.applyServerOps(msg.ops)
        }
      } else if (msg.type === "ack") {
        this.clearAckTimeout()
        this.chunkInFlight = false
        const ackRes = this.sync.onAck(msg)
        if (ackRes.needsResync) {
          this.resetOutboundChunks()
          this.sendWs(this.sync.createHelloMessage())
          this.startAckTimeout(ws)
        } else {
          this.reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS
          if (this.error !== null) {
            this.error = null
          }
          this.pumpOutboundChunks()
          this.callbacks.onChange()
        }
      } else if (msg.type === "rejected") {
        if (this.composing) {
          this.deferredRejects.push(msg)
        } else {
          this.handleRejected(msg)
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
      if (this.ws !== ws) return
      this.ws = null
      this.wsPeers = 0
      this.deferredWelcome = null
      this.deferredWsOps = []
      this.deferredRejects = []
      this.resetOutboundChunks()
      this.sync.onDisconnect()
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
    const delay = this.reconnectDelayMs
    this.reconnectDelayMs = Math.min(MAX_RECONNECT_DELAY_MS, delay * 2)
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null
      this.connectWebSocket()
    }, delay)
  }

  private emitLocalResult(res: LocalEdit): void {
    if (res.ops.length === 0) return
    if (this.sync.isConnected()) {
      this.enqueueOutboundChunks(res.chunks)
    }
    if (this.bc) {
      const wireOps =
        res.opsToSend.length > 0 ? res.opsToSend : encodePackedLog(packLog(res.ops))
      this.bc.postMessage({
        type: "ops",
        roomId: this.roomId,
        from: this.sync.getReplicaId(),
        ops: wireOps,
      } satisfies TabMessage)
    }
  }

  /** Notify, persist, and broadcast once per command, preserving Fugue's wire chunks. */
  private runCommand(kind: "edit" | "undo" | "redo", count: number, step: (i: number) => LocalEdit) {
    const results: LocalEdit[] = []
    this.grouping = count > 1
    try {
      for (let i = 0; i < count; i++) {
        const result = step(i)
        // A peer may already have deleted an insertion. Its undo creates no redo entry.
        if (result.ops.length) results.push(result)
      }
    } finally {
      this.grouping = false
    }
    if (!results.length) return { ops: [], caretAnchor: null }
    if (kind === "edit") this.redoSizes = []
    const inverse = kind === "undo" ? this.redoSizes : this.undoSizes
    inverse.push(results.length)

    const batch = results.length === 1 ? results[0] : {
      ops: results.flatMap((r) => r.ops),
      opsToSend: results.flatMap((r) => r.opsToSend),
      chunks: results.flatMap((r) => r.chunks),
    }
    this.emitLocalResult(batch)
    if (count > 1) {
      this.persist()
      this.callbacks.onChange()
    }
    return { ops: batch.ops, caretAnchor: results[results.length - 1].caretAnchor ?? null }
  }

  /** Input ranges are sorted and disjoint. Work backwards so earlier offsets remain valid. */
  applyChanges(changes: readonly TextChange[]): FugueOp[] {
    const doc = this.doc
    const singleUnit = doc.length === doc.toString().length
    return this.runCommand("edit", changes.length, (i) => {
      const { from, to, insert } = changes[changes.length - 1 - i]
      const start = singleUnit ? from : doc.utf16ToOffset(from)
      const end = singleUnit ? to : doc.utf16ToOffset(to)
      return this.sync.replace(start, end - start, insert)
    }).ops
  }

  /** Apply a selection-aware controlled textarea edit as exact Fugue CRDT ops. */
  applyTextEdit(nextText: string, hint?: TextEditHint): FugueOp[] {
    return this.runCommand("edit", 1, () => this.sync.applyTextEdit(nextText, hint)).ops
  }

  /** Apply a controlled textarea value change as minimal Fugue CRDT ops (value-only fallback). */
  applyText(nextText: string): FugueOp[] {
    return this.runCommand("edit", 1, () => this.sync.applyLocalText(nextText)).ops
  }

  /** Undo this peer's last command, including all lines of an indent. */
  undo(): { ops: FugueOp[]; caretAnchor: CursorAnchor | null } {
    return this.runCommand("undo", this.undoSizes.pop() ?? 1, () => this.sync.undo())
  }

  redo(): { ops: FugueOp[]; caretAnchor: CursorAnchor | null } {
    return this.runCommand("redo", this.redoSizes.pop() ?? 1, () => this.sync.redo())
  }

  destroy(): void {
    this.closed = true
    this.unsubSync()
    if (this.handlePageHide && typeof window !== "undefined") {
      window.removeEventListener("pagehide", this.handlePageHide)
      this.handlePageHide = null
    }
    this.sendTabBye()
    this.clearAckTimeout()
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
