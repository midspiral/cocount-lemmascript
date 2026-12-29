import {
  SyncRoom,
  encodePackedLog,
  parsePackedLog,
  type PackedOp,
} from "fugue-lemmascript"
import { COCODE_MAX_WIRE_OPS, COCODE_ROOM_OPTIONS } from "../shared/protocol.js"

/** Fresh `v0.3` SQLite table storing compact `WirePackedOp[]` RLE batches (clean break, no legacy migration). */
export const COCODE_BATCHES_TABLE = "fugue_packed_batches_v3"
export const BATCH_ROW_MAX_RUNS = 2_000

export interface CocodeRoomStorage {
  sql: {
    exec(query: string, ...bindings: unknown[]): { toArray(): unknown[] }
  }
  transactionSync<T>(closure: () => T): T
}

export function ensureCocodeSchema(storage: CocodeRoomStorage): void {
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS ${COCODE_BATCHES_TABLE} (
      seq INTEGER PRIMARY KEY,
      ops_json TEXT NOT NULL
    )
  `)
}

export function appendCocodeBatchRows(storage: CocodeRoomStorage, ops: PackedOp[]): void {
  if (ops.length === 0) return
  ensureCocodeSchema(storage)
  storage.transactionSync(() => {
    for (let i = 0; i < ops.length; i += BATCH_ROW_MAX_RUNS) {
      const slice = ops.slice(i, i + BATCH_ROW_MAX_RUNS)
      storage.sql.exec(
        `INSERT INTO ${COCODE_BATCHES_TABLE} (ops_json) VALUES (?)`,
        JSON.stringify(encodePackedLog(slice)),
      )
    }
  })
}

/**
 * Load a Cocode room from durable `v0.3` SQLite storage (`fugue_packed_batches_v3`).
 * Propagates any parse or history integrity failure so a corrupt or unreadable room
 * never silently opens empty and shadows stored data.
 */
export async function loadCocodeRoom(
  roomId: string,
  storage: CocodeRoomStorage,
): Promise<SyncRoom> {
  ensureCocodeSchema(storage)
  const batches: PackedOp[][] = []

  const batchRows = storage.sql
    .exec(`SELECT ops_json FROM ${COCODE_BATCHES_TABLE} ORDER BY seq ASC`)
    .toArray() as Array<{ ops_json: string }>
  for (const row of batchRows) {
    const packed = parsePackedLog(JSON.parse(String(row.ops_json)), {
      maxOps: COCODE_MAX_WIRE_OPS,
    })
    if (!packed) {
      throw new Error(`Corrupt ${COCODE_BATCHES_TABLE} row in SQLite storage`)
    }
    if (packed.length > 0) batches.push(packed)
  }

  const room = SyncRoom.fromPackedBatches(batches, {
    roomId,
    ...COCODE_ROOM_OPTIONS,
  })
  if (room.getDoc().pendingCount > 0) {
    throw new Error(
      `Stored room batches left ${room.getDoc().pendingCount} unresolved pending operation(s)`,
    )
  }
  return room
}
