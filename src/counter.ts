import {
  applyOp,
  canApplyOp,
  makeInitialTree,
  renderText,
  type FugueNode,
  type FugueOp,
} from "fugue-lemmascript"

/** Whitespace-delimited word count (matching counter.reflective.ink). */
export function countWords(text: string): number {
  const trimmed = text.trim()
  if (trimmed.length === 0) return 0
  return trimmed.split(/\s+/).length
}

/** Total character count including spaces and newlines (matching counter.reflective.ink). */
export function countChars(text: string): number {
  return text.length
}

export interface WordDiffPart {
  kind: "equal" | "add" | "del"
  text: string
}

function tokenizeWords(text: string): string[] {
  if (text.length === 0) return []
  return text.match(/\S+|\s+/g) ?? []
}

function pushCoalesced(out: WordDiffPart[], kind: WordDiffPart["kind"], text: string): void {
  if (text.length === 0) return
  const last = out[out.length - 1]
  if (last && last.kind === kind) {
    last.text += text
  } else {
    out.push({ kind, text })
  }
}

/**
 * Exact word-by-word LCS diff preserving whitespace and newlines.
 * Trims common prefix/suffix first so typical edits diff in O(changed^2) time.
 */
export function diffWords(before: string, after: string): WordDiffPart[] {
  if (before === after) {
    return before.length === 0 ? [] : [{ kind: "equal", text: before }]
  }

  const a = tokenizeWords(before)
  const b = tokenizeWords(after)

  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) {
    start += 1
  }

  let aEnd = a.length
  let bEnd = b.length
  while (aEnd > start && bEnd > start && a[aEnd - 1] === b[bEnd - 1]) {
    aEnd -= 1
    bEnd -= 1
  }

  const out: WordDiffPart[] = []
  if (start > 0) {
    pushCoalesced(out, "equal", a.slice(0, start).join(""))
  }

  const midA = a.slice(start, aEnd)
  const midB = b.slice(start, bEnd)
  const m = midA.length
  const n = midB.length

  if (m === 0) {
    pushCoalesced(out, "add", midB.join(""))
  } else if (n === 0) {
    pushCoalesced(out, "del", midA.join(""))
  } else if (m * n > 250_000) {
    // Safety fallback for gigantic diffs: treat changed middle span as del + add
    pushCoalesced(out, "del", midA.join(""))
    pushCoalesced(out, "add", midB.join(""))
  } else {
    // Standard LCS dynamic programming table on midA[0..m] x midB[0..n]
    const stride = n + 1
    const dp = new Int32Array((m + 1) * stride)
    for (let i = m - 1; i >= 0; i--) {
      const row = i * stride
      const nextRow = (i + 1) * stride
      for (let j = n - 1; j >= 0; j--) {
        if (midA[i] === midB[j]) {
          dp[row + j] = dp[nextRow + j + 1] + 1
        } else {
          const down = dp[nextRow + j]
          const right = dp[row + j + 1]
          dp[row + j] = down >= right ? down : right
        }
      }
    }

    let i = 0
    let j = 0
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        pushCoalesced(out, "equal", midA[i])
        i += 1
        j += 1
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
        pushCoalesced(out, "del", midA[i])
        i += 1
      } else {
        pushCoalesced(out, "add", midB[j])
        j += 1
      }
    }
    while (i < m) {
      pushCoalesced(out, "del", midA[i])
      i += 1
    }
    while (j < n) {
      pushCoalesced(out, "add", midB[j])
      j += 1
    }
  }

  if (aEnd < a.length) {
    pushCoalesced(out, "equal", a.slice(aEnd).join(""))
  }

  return out
}

export interface HistoryCheckpoint {
  index: number
  opCount: number
  text: string
  words: number
  chars: number
  label: string
}

/** Replay the first `opCount` causally ordered Fugue ops through the verified core. */
export function replayOpsAt(ops: FugueOp[], opCount: number): string {
  const limit = Math.max(0, Math.min(opCount, ops.length))
  let nodes = makeInitialTree()
  for (let i = 0; i < limit; i++) {
    const op = ops[i]
    if (canApplyOp(nodes, op)) {
      nodes = applyOp(nodes, op)
    }
  }
  return renderText(nodes)
}

function opReplica(op: FugueOp): number {
  return op.tag === "insert" ? op.id.replica : op.target.replica
}

/**
 * Fast random-access timeline over a causal `FugueOp[]` log.
 * Caches a `FugueNode[]` snapshot every `stride` ops in one linear pass so
 * scrubbing to *any* op index `0..opCount` renders in < 1ms (60fps smooth).
 */
export class OpTimeline {
  readonly ops: FugueOp[]
  readonly opCount: number
  readonly wordStops: number[]
  private readonly stride: number
  private readonly snapshots: FugueNode[][]
  private readonly textCache = new Map<number, string>()

  constructor(ops: FugueOp[], stride = 16) {
    this.ops = ops
    this.opCount = ops.length
    this.stride = Math.max(1, stride)
    this.snapshots = []

    const stops: number[] = [0]
    let nodes = makeInitialTree()
    this.snapshots.push(nodes)

    for (let i = 0; i < ops.length; i++) {
      const op = ops[i]
      if (canApplyOp(nodes, op)) {
        nodes = applyOp(nodes, op)
      }
      const k = i + 1
      if (k % this.stride === 0) {
        this.snapshots.push(nodes)
      }

      const nextOp = ops[i + 1]
      const isLast = i === ops.length - 1
      const switchedTag = nextOp !== undefined && nextOp.tag !== op.tag
      const endedWord =
        op.tag === "insert" &&
        /\s/.test(op.value) &&
        (nextOp === undefined || nextOp.tag !== "insert" || !/\s/.test(nextOp.value))
      if (isLast || switchedTag || endedWord) {
        if (stops[stops.length - 1] !== k) {
          stops.push(k)
        }
      }
    }
    this.wordStops = stops
  }

  /** Reconstruct exact document text at causal op index `opIndex` (`0..opCount`). */
  textAt(opIndex: number): string {
    const k = Math.max(0, Math.min(opIndex, this.opCount))
    const cached = this.textCache.get(k)
    if (cached !== undefined) return cached

    const snapIdx = Math.floor(k / this.stride)
    let nodes = this.snapshots[snapIdx]
    const start = snapIdx * this.stride
    for (let i = start; i < k; i++) {
      const op = this.ops[i]
      if (canApplyOp(nodes, op)) {
        nodes = applyOp(nodes, op)
      }
    }
    const text = renderText(nodes)
    this.textCache.set(k, text)
    return text
  }

  /** Previous word/edit milestone strictly before `opIndex`. */
  prevWordStop(opIndex: number): number {
    for (let i = this.wordStops.length - 1; i >= 0; i--) {
      if (this.wordStops[i] < opIndex) return this.wordStops[i]
    }
    return 0
  }

  /** Next word/edit milestone strictly after `opIndex`. */
  nextWordStop(opIndex: number): number {
    for (let i = 0; i < this.wordStops.length; i++) {
      if (this.wordStops[i] > opIndex) return this.wordStops[i]
    }
    return this.opCount
  }
}

/**
 * Group a FugueDoc's causal op log into intuitive checkpoints
 * (word boundaries, insert/delete switches, collaborator switches, and chunked bursts)
 * in a single linear pass over the verified Fugue tree.
 */
export function buildHistoryCheckpoints(ops: FugueOp[]): HistoryCheckpoint[] {
  const checkpoints: HistoryCheckpoint[] = [
    {
      index: 0,
      opCount: 0,
      text: "",
      words: 0,
      chars: 0,
      label: "Start",
    },
  ]

  if (ops.length === 0) return checkpoints

  let nodes = makeInitialTree()
  let lastCheckpointAt = 0
  let lastText = ""

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]
    if (canApplyOp(nodes, op)) {
      nodes = applyOp(nodes, op)
    }

    const opCount = i + 1
    const nextOp = ops[i + 1]
    const isLast = i === ops.length - 1
    const sinceLast = opCount - lastCheckpointAt

    const switchedTag = nextOp !== undefined && nextOp.tag !== op.tag
    const switchedReplica =
      nextOp !== undefined &&
      op.tag === "insert" &&
      nextOp.tag === "insert" &&
      opReplica(nextOp) !== opReplica(op)
    const endedWord =
      op.tag === "insert" &&
      /\s/.test(op.value) &&
      (nextOp === undefined || nextOp.tag !== "insert" || !/\s/.test(nextOp.value))
    const burstLimit = sinceLast >= 16

    if (isLast || switchedTag || switchedReplica || endedWord || burstLimit) {
      const text = renderText(nodes)
      if (isLast || text !== lastText) {
        checkpoints.push({
          index: checkpoints.length,
          opCount,
          text,
          words: countWords(text),
          chars: countChars(text),
          label: isLast ? "Current" : `Step ${checkpoints.length}`,
        })
        lastCheckpointAt = opCount
        lastText = text
      }
    }
  }

  return checkpoints
}
