import type { FugueId, FugueOp, Side, SyncState } from "fugue-lemmascript"

/** Client -> Cloudflare Durable Object messages */
export type ClientMessage =
  | { type: "hello"; replicaId: number; state: SyncState }
  | { type: "ops"; replicaId: number; ops: FugueOp[] }
  | { type: "delta"; replicaId: number; ops: FugueOp[] }

/** Cloudflare Durable Object -> Client messages */
export type ServerMessage =
  | { type: "sync"; ops: FugueOp[]; state: SyncState; peers: number }
  | { type: "ops"; from: number; ops: FugueOp[] }
  | { type: "peers"; peers: number }
  | { type: "error"; message: string }

/** Local same-browser BroadcastChannel messages (works offline across tabs) */
export type TabMessage =
  | { type: "ops"; from: number; ops: FugueOp[] }
  | { type: "sync-req"; from: number; state: SyncState }
  | { type: "sync-res"; from: number; to: number; ops: FugueOp[] }
  | { type: "bye"; from: number }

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

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

function isNonNegSafeInt(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0
}

function isPositiveSafeInt(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 1
}

function isNonNegIntKey(k: string): boolean {
  if (k.length === 0) return false
  const n = Number(k)
  return Number.isSafeInteger(n) && n >= 0 && String(n) === k
}

function parseNodeId(raw: unknown, allowRoot: boolean): FugueId | null {
  if (!isPlainObject(raw)) return null
  const { replica, counter } = raw
  if (allowRoot && replica === 0 && counter === 0) {
    return { replica: 0, counter: 0 }
  }
  if (!isPositiveSafeInt(replica) || !isPositiveSafeInt(counter)) {
    return null
  }
  return { replica, counter }
}

/**
 * Strictly validate and sanitize a `FugueOp` from untrusted JSON.
 * Accepts exactly 1 Unicode code point per insert op (UTF-16 length 1 or 2 for emoji)
 * and rejects non-strings, objects, multi-character strings, invalid IDs, and left-of-root ops.
 */
export function parseFugueOp(raw: unknown): FugueOp | null {
  if (!isPlainObject(raw)) return null
  if (raw.tag === "insert") {
    const id = parseNodeId(raw.id, false)
    const parent = parseNodeId(raw.parent, true)
    if (!id || !parent) return null
    const side: Side | null = raw.side === "left" || raw.side === "right" ? raw.side : null
    if (!side) return null
    if (parent.replica === 0 && parent.counter === 0 && side === "left") return null
    if (typeof raw.value !== "string") return null
    if (raw.value.length === 1) {
      // Single UTF-16 code unit
    } else if (raw.value.length === 2) {
      // Must be a valid surrogate pair (one astral Unicode code point, e.g. emoji)
      const hi = raw.value.charCodeAt(0)
      const lo = raw.value.charCodeAt(1)
      if (hi < 0xd800 || hi > 0xdbff || lo < 0xdc00 || lo > 0xdfff) return null
    } else {
      return null
    }
    return { tag: "insert", id, parent, side, value: raw.value }
  }
  if (raw.tag === "delete") {
    const target = parseNodeId(raw.target, false)
    if (!target) return null
    return { tag: "delete", target }
  }
  return null
}

function isDotKey(raw: unknown): raw is string {
  if (typeof raw !== "string") return false
  const colon = raw.indexOf(":")
  if (colon <= 0 || colon !== raw.lastIndexOf(":")) return false
  const left = raw.slice(0, colon)
  const right = raw.slice(colon + 1)
  if (!isNonNegIntKey(left) || !isNonNegIntKey(right)) return false
  return Number(left) >= 1 && Number(right) >= 1
}

/** Strictly validate and sanitize a `SyncState` (Dotted Version Vector) from untrusted JSON. */
export function parseSyncState(raw: unknown): SyncState | null {
  if (!isPlainObject(raw)) return null
  if (!isPlainObject(raw.vv)) return null
  if (!Array.isArray(raw.dots)) return null
  if (!Array.isArray(raw.deleted)) return null

  const vv: Record<number, number> = {}
  for (const [k, v] of Object.entries(raw.vv)) {
    if (!isNonNegIntKey(k) || !isNonNegSafeInt(v)) return null
    vv[Number(k)] = v
  }

  const dots: string[] = []
  for (const item of raw.dots) {
    if (!isDotKey(item)) return null
    dots.push(item)
  }

  const deleted: string[] = []
  for (const item of raw.deleted) {
    if (!isDotKey(item)) return null
    deleted.push(item)
  }

  return { vv, dots, deleted }
}

/** Strictly validate and sanitize a `ClientMessage` from untrusted JSON. */
export function parseClientMessage(raw: unknown): ClientMessage | null {
  if (!isPlainObject(raw)) return null
  if (!isPositiveSafeInt(raw.replicaId)) return null

  if (raw.type === "hello") {
    const state = parseSyncState(raw.state)
    if (!state) return null
    return { type: "hello", replicaId: raw.replicaId, state }
  }

  if (raw.type === "ops" || raw.type === "delta") {
    if (!Array.isArray(raw.ops)) return null
    const ops: FugueOp[] = []
    for (const item of raw.ops) {
      const op = parseFugueOp(item)
      if (!op) return null
      ops.push(op)
    }
    return { type: raw.type, replicaId: raw.replicaId, ops }
  }

  return null
}
