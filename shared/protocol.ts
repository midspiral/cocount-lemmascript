import {
  parseClientMessage,
  parsePackedLog,
  parseServerMessage,
  parseSpanSyncState,
  type SyncClientMessage,
  type SyncServerMessage,
  type SyncState,
  type WirePackedOp,
} from "fugue-lemmascript"

export {
  parseClientMessage,
  parsePackedLog,
  parseSpanSyncState,
  type SyncClientMessage,
  type SyncServerMessage,
  type WirePackedOp,
}

/** Shared `SyncRoom` limits used by both the Cloudflare Durable Object and tests. */
export const COCOUNT_ROOM_OPTIONS = {
  maxNodes: 250_000,
  maxOpsPerMessage: 4_000,
} as const

export const COCOUNT_MAX_WIRE_OPS = 500_000
export const COCOUNT_MAX_SYNC_STATE_ENTRIES = COCOUNT_ROOM_OPTIONS.maxNodes

/** Cloudflare Durable Object -> Client messages (`fugue-lemmascript` v3 sync + Cocount presence/errors). */
export type CocountServerMessage =
  | SyncServerMessage
  | { type: "peers"; peers: number }
  | { type: "error"; message: string }

/** Local same-browser BroadcastChannel messages (`v3` compressed runs & interval DVV). */
export type TabMessage =
  | { type: "ops"; roomId: string; from: number; ops: WirePackedOp[] }
  | { type: "sync-req"; roomId: string; from: number; state: SyncState }
  | { type: "sync-res"; roomId: string; from: number; to: number; ops: WirePackedOp[] }
  | { type: "bye"; roomId: string; from: number }

export function parseCocountClientMessage(raw: unknown): SyncClientMessage | null {
  return parseClientMessage(raw, {
    maxOps: COCOUNT_ROOM_OPTIONS.maxOpsPerMessage,
    maxSyncStateEntries: COCOUNT_MAX_SYNC_STATE_ENTRIES,
  })
}

export function parseCocountServerMessage(raw: unknown): CocountServerMessage | null {
  const syncMsg = parseServerMessage(raw, {
    maxOps: COCOUNT_MAX_WIRE_OPS,
    maxSyncStateEntries: COCOUNT_MAX_SYNC_STATE_ENTRIES,
  })
  if (syncMsg) return syncMsg
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  if (
    rec.type === "peers" &&
    typeof rec.peers === "number" &&
    Number.isSafeInteger(rec.peers) &&
    rec.peers >= 0
  ) {
    return { type: "peers", peers: rec.peers }
  }
  if (rec.type === "error" && typeof rec.message === "string") {
    return { type: "error", message: rec.message }
  }
  return null
}

export function sanitizeRoomId(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/^#/, "")
    .replace(/^\/+/, "")
    .replace(/[^a-z0-9-_]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64)
  return cleaned || "default"
}

/**
 * Generate a 128-bit cryptographically random room slug (32 lowercase hex chars).
 * Lowercase hex is invariant under `sanitizeRoomId` and unguessable so random rooms
 * never collide or expose another user's draft or Diff history.
 */
export function generateRoomId(): string {
  const bytes = new Uint8Array(16)
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256)
    }
  }
  let hex = ""
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0")
  }
  return hex
}
