import {
  SyncRoom,
  encodePackedLog,
  parsePackedLog,
  type PackedOp,
} from "fugue-lemmascript"
import { COCOUNT_MAX_WIRE_OPS, COCOUNT_ROOM_OPTIONS } from "../shared/protocol.js"

/** Fresh `v0.3` SQLite table storing compact `WirePackedOp[]` RLE batches (clean break, no legacy migration). */
export const COCOUNT_BATCHES_TABLE = "fugue_packed_batches_v3"
export const BATCH_ROW_MAX_RUNS = 2_000

export interface CocountRoomStorage {
  sql: {
    exec(query: string, ...bindings: unknown[]): { toArray(): unknown[] }
  }
  transactionSync<T>(closure: () => T): T
}

export function ensureCocountSchema(storage: CocountRoomStorage): void {
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS ${COCOUNT_BATCHES_TABLE} (
      seq INTEGER PRIMARY KEY,
      ops_json TEXT NOT NULL
    )
  `)
}

export function appendCocountBatchRows(storage: CocountRoomStorage, ops: PackedOp[]): void {
  if (ops.length === 0) return
  ensureCocountSchema(storage)
  storage.transactionSync(() => {
    for (let i = 0; i < ops.length; i += BATCH_ROW_MAX_RUNS) {
      const slice = ops.slice(i, i + BATCH_ROW_MAX_RUNS)
      storage.sql.exec(
        `INSERT INTO ${COCOUNT_BATCHES_TABLE} (ops_json) VALUES (?)`,
        JSON.stringify(encodePackedLog(slice)),
      )
    }
  })
}

/**
 * Load a CoCount room from durable `v0.3` SQLite storage (`fugue_packed_batches_v3`).
 * Propagates any parse or history integrity failure so a corrupt or unreadable room
 * never silently opens empty and shadows stored data.
 */
export async function loadCocountRoom(
  roomId: string,
  storage: CocountRoomStorage,
): Promise<SyncRoom> {
  ensureCocountSchema(storage)
  const batches: PackedOp[][] = []

  const batchRows = storage.sql
    .exec(`SELECT ops_json FROM ${COCOUNT_BATCHES_TABLE} ORDER BY seq ASC`)
    .toArray() as Array<{ ops_json: string }>
  for (const row of batchRows) {
    const packed = parsePackedLog(JSON.parse(String(row.ops_json)), {
      maxOps: COCOUNT_MAX_WIRE_OPS,
    })
    if (!packed) {
      throw new Error(`Corrupt ${COCOUNT_BATCHES_TABLE} row in SQLite storage`)
    }
    if (packed.length > 0) batches.push(packed)
  }

  const room = SyncRoom.fromPackedBatches(batches, {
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
