import {
  FugueDoc,
  SyncRoom,
  chunkOps,
  parseFugueOp,
  parseFugueOps,
  type FugueOp,
} from "fugue-lemmascript"
import { COCOUNT_ROOM_OPTIONS } from "../shared/protocol.js"

export const LEGACY_KV_KEY = "fugue_doc_v1"
export const BATCH_ROW_CHUNK_SIZE = 2_000

export interface CocountRoomStorage {
  sql: {
    exec(query: string, ...bindings: unknown[]): { toArray(): unknown[] }
  }
  get<T = unknown>(key: string): Promise<T | undefined>
  delete(key: string): Promise<boolean>
  transactionSync<T>(closure: () => T): T
}

export function ensureCocountSchema(storage: CocountRoomStorage): void {
  // Store one row per persisted op batch WITHOUT AUTOINCREMENT (1 SQLite row write per message,
  // avoiding both per-op write amplification and sqlite_sequence overhead on the Free plan).
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS fugue_batches (
      seq INTEGER PRIMARY KEY,
      ops_json TEXT NOT NULL
    )
  `)
}

export function appendCocountBatchRows(storage: CocountRoomStorage, ops: FugueOp[]): void {
  if (ops.length === 0) return
  ensureCocountSchema(storage)
  const chunks = chunkOps(ops, BATCH_ROW_CHUNK_SIZE)
  storage.transactionSync(() => {
    for (const batch of chunks) {
      storage.sql.exec(
        "INSERT INTO fugue_batches (ops_json) VALUES (?)",
        JSON.stringify(batch),
      )
    }
  })
}

function hasLegacyOpsTable(storage: CocountRoomStorage): boolean {
  const rows = storage.sql
    .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'fugue_ops'")
    .toArray()
  return rows.length > 0
}

/**
 * Load a CoCount room from durable SQLite storage, performing a crash-safe one-time
 * migration from the legacy single-key KV snapshot (`fugue_doc_v1`) when present.
 *
 * Never swallows migration parse, unresolved-pending, or SQLite write failures into
 * an empty writable room: callers must retry loading before accepting any new edits so
 * a subsequent write can never shadow or hide the legacy KV document.
 */
export async function loadAndMigrateCocountRoom(
  roomId: string,
  storage: CocountRoomStorage,
): Promise<SyncRoom> {
  ensureCocountSchema(storage)
  const batches: FugueOp[][] = []

  // 1. Backward compatibility: read any legacy row-per-op `fugue_ops` rows first
  if (hasLegacyOpsTable(storage)) {
    const legacyRows = storage.sql
      .exec("SELECT op_json FROM fugue_ops ORDER BY seq ASC")
      .toArray() as Array<{ op_json: string }>
    const legacyOps: FugueOp[] = []
    for (const row of legacyRows) {
      const op = parseFugueOp(JSON.parse(String(row.op_json)), {
        allowLegacySurrogate: true,
      })
      if (!op) {
        throw new Error("Corrupt fugue_ops row in SQLite storage")
      }
      legacyOps.push(op)
    }
    if (legacyOps.length > 0) batches.push(legacyOps)
  }

  // 2. Read current row-per-batch `fugue_batches` rows
  const batchRows = storage.sql
    .exec("SELECT ops_json FROM fugue_batches ORDER BY seq ASC")
    .toArray() as Array<{ ops_json: string }>
  for (const row of batchRows) {
    const ops = parseFugueOps(JSON.parse(String(row.ops_json)), {
      maxOps: 500_000,
      allowLegacySurrogate: true,
    })
    if (!ops) {
      throw new Error("Corrupt fugue_batches row in SQLite storage")
    }
    if (ops.length > 0) batches.push(ops)
  }

  // 3. Crash-safe one-time migration from legacy single-value KV snapshot if present
  const legacySaved = await storage.get<string>(LEGACY_KV_KEY)
  if (legacySaved !== undefined) {
    if (typeof legacySaved !== "string") {
      throw new Error("Corrupt legacy KV snapshot in durable storage")
    }
    const legacyDoc = FugueDoc.load(legacySaved, 1)
    if (legacyDoc.pendingCount > 0) {
      throw new Error(
        `Legacy KV snapshot has ${legacyDoc.pendingCount} unresolved pending operation(s)`,
      )
    }
    // The migrated log must pass the same validation on the next SQLite load.
    const opLog = parseFugueOps(legacyDoc.getOpLog(), {
      maxOps: 500_000,
      allowLegacySurrogate: true,
    })
    if (!opLog) throw new Error("Corrupt operation in legacy KV snapshot")
    let opsToWrite: FugueOp[] = []
    if (batches.length === 0) {
      opsToWrite = opLog
    } else if (opLog.length > 0) {
      // Recovery if a prior migration committed SQLite rows but crashed before deleting KV
      const existingRoom = SyncRoom.fromOpBatches(batches, {
        roomId,
        ...COCOUNT_ROOM_OPTIONS,
      })
      // Check the contents of shared insert IDs before discarding the KV copy.
      const checked = existingRoom.getDoc().applyBatchChecked(opLog)
      if (!checked.ok) throw new Error("Legacy KV snapshot conflicts with stored operations")
      opsToWrite = checked.applied
    }

    const candidateBatches = opsToWrite.length > 0 ? [...batches, opsToWrite] : batches
    const migratedRoom = SyncRoom.fromOpBatches(candidateBatches, {
      roomId,
      ...COCOUNT_ROOM_OPTIONS,
    })
    if (migratedRoom.getDoc().pendingCount > 0) {
      throw new Error(
        `Migrated room left ${migratedRoom.getDoc().pendingCount} unresolved pending operation(s)`,
      )
    }

    // Write to SQLite BEFORE deleting the legacy KV key; propagate any write failure
    // so the room never opens empty and shadows the KV document on subsequent loads.
    if (opsToWrite.length > 0) {
      appendCocountBatchRows(storage, opsToWrite)
    }
    await storage.delete(LEGACY_KV_KEY)
    return migratedRoom
  }

  const room = SyncRoom.fromOpBatches(batches, {
    roomId,
    ...COCOUNT_ROOM_OPTIONS,
  })
  if (room.getDoc().pendingCount > 0) {
    throw new Error(
      `Stored room batches left ${room.getDoc().pendingCount} unresolved pending operation(s)`,
    )
  }
  return room
}
