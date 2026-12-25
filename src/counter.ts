import {
  applyOpFast,
  canApplyOpFast,
  idEq,
  idLess,
  makeInitialTree,
  renderFromOrderFast,
  traverseTreeFast,
  visibleOrderFast,
  type FugueId,
  type FugueNode,
  type FugueOp,
} from "fugue-lemmascript"

function nodeIdKey(id: FugueId): string {
  return `${id.replica}:${id.counter}`
}

function replayOpsIntoTree(ops: FugueOp[], limit: number): FugueNode[] {
  const end = Math.max(0, Math.min(limit, ops.length))
  if (end === 0) return makeInitialTree()
  if (end <= 32) {
    let nodes = makeInitialTree()
    for (let i = 0; i < end; i++) {
      const op = ops[i]
      if (canApplyOpFast(nodes, op)) {
        nodes = applyOpFast(nodes, op)
      }
    }
    return nodes
  }
  const byId = new Map<string, FugueNode>()
  const init = makeInitialTree()
  for (let i = 0; i < init.length; i++) {
    byId.set(nodeIdKey(init[i].id), init[i])
  }
  for (let i = 0; i < end; i++) {
    const op = ops[i]
    if (op.tag === "insert") {
      if (op.id.replica <= 0 || op.id.counter <= 0) continue
      if (op.parent.replica === 0 && op.parent.counter === 0 && op.side === "left") continue
      const k = nodeIdKey(op.id)
      if (byId.has(k) || !byId.has(nodeIdKey(op.parent))) continue
      byId.set(k, {
        id: op.id,
        parent: op.parent,
        side: op.side,
        value: op.value,
        deleted: false,
      })
    } else {
      if (op.target.replica <= 0 || op.target.counter <= 0) continue
      const k = nodeIdKey(op.target)
      const cur = byId.get(k)
      if (cur && !cur.deleted) {
        byId.set(k, {
          id: cur.id,
          parent: cur.parent,
          side: cur.side,
          value: cur.value,
          deleted: true,
        })
      }
    }
  }
  const nodes = Array.from(byId.values())
  nodes.sort((a, b) => (idLess(a.id, b.id) ? -1 : idEq(a.id, b.id) ? 0 : 1))
  return nodes
}

function renderTreeFast(nodes: FugueNode[]): string {
  const order = traverseTreeFast(nodes)
  const vis = visibleOrderFast(nodes, order)
  return renderFromOrderFast(nodes, vis)
}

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

const MAX_MYERS_D = 2_000

/**
 * Minimal word-by-word Myers O((M + N) * D) diff preserving whitespace and newlines.
 * Trims common prefix/suffix first; sparse edits on long documents (e.g., changing the
 * first and last word of a 5,000-word draft) stay O(N) instead of O(N^2).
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
  } else {
    const limitD = Math.min(m + n, MAX_MYERS_D)
    const offset = limitD
    const v = new Int32Array(2 * limitD + 1)
    const trace: Int32Array[] = []
    let foundD = -1

    for (let d = 0; d <= limitD; d++) {
      let reached = false
      for (let k = -d; k <= d; k += 2) {
        let x: number
        if (d === 0) {
          x = 0
        } else if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
          x = v[offset + k + 1]
        } else {
          x = v[offset + k - 1] + 1
        }
        let y = x - k
        while (x < m && y < n && midA[x] === midB[y]) {
          x += 1
          y += 1
        }
        v[offset + k] = x
        if (x >= m && y >= n) {
          reached = true
          break
        }
      }
      trace.push(v.slice(offset - d, offset + d + 1))
      if (reached) {
        foundD = d
        break
      }
    }

    if (foundD < 0) {
      // Fallback only when more than MAX_MYERS_D tokens genuinely differ
      pushCoalesced(out, "del", midA.join(""))
      pushCoalesced(out, "add", midB.join(""))
    } else {
      const reversed: WordDiffPart[] = []
      let x = m
      let y = n
      for (let d = foundD; d >= 1; d--) {
        const prev = trace[d - 1]
        const prevOffset = d - 1
        const k = x - y
        const prevK =
          k === -d || (k !== d && prev[prevOffset + k - 1] < prev[prevOffset + k + 1])
            ? k + 1
            : k - 1
        const prevX = prev[prevOffset + prevK]
        const prevY = prevX - prevK

        while (x > prevX && y > prevY) {
          reversed.push({ kind: "equal", text: midA[x - 1] })
          x -= 1
          y -= 1
        }
        if (x > prevX) {
          reversed.push({ kind: "del", text: midA[prevX] })
        } else {
          reversed.push({ kind: "add", text: midB[prevY] })
        }
        x = prevX
        y = prevY
      }
      while (x > 0 && y > 0) {
        reversed.push({ kind: "equal", text: midA[x - 1] })
        x -= 1
        y -= 1
      }
      for (let i = reversed.length - 1; i >= 0; i--) {
        pushCoalesced(out, reversed[i].kind, reversed[i].text)
      }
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

/** Replay the first `opCount` causally ordered Fugue ops through the verified iterative core. */
export function replayOpsAt(ops: FugueOp[], opCount: number): string {
  return renderTreeFast(replayOpsIntoTree(ops, opCount))
}

function opReplica(op: FugueOp): number {
  return op.tag === "insert" ? op.id.replica : op.target.replica
}

/**
 * Fast, stack-safe random-access timeline over a causal `FugueOp[]` log.
 * Computes word boundaries in O(N) without cloning the tree on every op, and replays
 * requested revisions in O(k log k) using Map-indexed integration + Dafny-verified
 * iterative rendering — keeping Diff opening responsive even at 40,000+ characters.
 */
export class OpTimeline {
  readonly ops: FugueOp[]
  readonly opCount: number
  readonly wordStops: number[]
  private readonly textCache = new Map<number, string>()

  constructor(ops: FugueOp[], _stride?: number) {
    this.ops = ops
    this.opCount = ops.length
    const stops: number[] = [0]

    for (let i = 0; i < ops.length; i++) {
      const op = ops[i]
      const k = i + 1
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
    this.textCache.set(0, "")
  }

  /** Reconstruct exact document text at causal op index `opIndex` (`0..opCount`). */
  textAt(opIndex: number): string {
    const k = Math.max(0, Math.min(opIndex, this.opCount))
    const cached = this.textCache.get(k)
    if (cached !== undefined) return cached

    const text = replayOpsAt(this.ops, k)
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
 * in a single linear pass over the verified iterative Fugue core.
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
    if (canApplyOpFast(nodes, op)) {
      nodes = applyOpFast(nodes, op)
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
      const text = renderTreeFast(nodes)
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
