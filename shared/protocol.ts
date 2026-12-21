import type { FugueOp, SyncState } from "fugue-lemmascript"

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

/** Local same-browser BroadcastChannel messages (works offline across tabs) */
export type TabMessage =
  | { type: "ops"; from: number; ops: FugueOp[] }
  | { type: "sync-req"; from: number; state: SyncState }
  | { type: "sync-res"; from: number; to: number; ops: FugueOp[] }

export function sanitizeRoomId(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/^#/, "")
    .replace(/^\/+/, "")
    .replace(/[^a-z0-9-_]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48)
  return cleaned || "default"
}

const ADJECTIVES = [
  "amber",
  "bright",
  "calm",
  "cedar",
  "clear",
  "crisp",
  "fern",
  "linen",
  "lucid",
  "maple",
  "mint",
  "mist",
  "olive",
  "paper",
  "quiet",
  "sage",
  "silver",
  "slate",
  "warm",
  "willow",
]

const NOUNS = [
  "draft",
  "folio",
  "leaf",
  "line",
  "note",
  "page",
  "pen",
  "phrase",
  "prose",
  "quill",
  "reed",
  "room",
  "sheet",
  "sketch",
  "stanza",
  "tally",
  "verse",
  "word",
]

export function generateRoomId(): string {
  const adj = ADJECTIVES[Math.floor(Math.random() * ADJECTIVES.length)]
  const noun = NOUNS[Math.floor(Math.random() * NOUNS.length)]
  const num = Math.floor(10 + Math.random() * 89)
  return `${adj}-${noun}-${num}`
}
