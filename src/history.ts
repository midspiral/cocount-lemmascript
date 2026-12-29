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

export interface LineDiffPart {
  kind: "equal" | "add" | "del"
  text: string
}

function tokenizeLines(text: string): string[] {
  // Keep the terminator with its line so a missing final newline is visible.
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? []
}

function pushCoalesced(out: LineDiffPart[], kind: LineDiffPart["kind"], text: string): void {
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
 * Myers diff on complete lines. Trim common ends and limit the trace for large rewrites.
 */
export function diffLines(before: string, after: string): LineDiffPart[] {
  if (before === after) {
    return before.length === 0 ? [] : [{ kind: "equal", text: before }]
  }

  const a = tokenizeLines(before)
  const b = tokenizeLines(after)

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

  const out: LineDiffPart[] = []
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
      // Fallback only when more than MAX_MYERS_D lines genuinely differ
      pushCoalesced(out, "del", midA.join(""))
      pushCoalesced(out, "add", midB.join(""))
    } else {
      const reversed: LineDiffPart[] = []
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

/** Replay the first `opCount` causally ordered Fugue ops through the verified iterative core. */
export function replayOpsAt(ops: FugueOp[], opCount: number): string {
  return renderTreeFast(replayOpsIntoTree(ops, opCount))
}

/** The slider can seek to any operation. The step buttons move by line or edit. */
export class OpTimeline {
  readonly opCount: number
  readonly stops: number[] = [0]
  private readonly textCache = new Map<number, string>()

  constructor(readonly ops: FugueOp[]) {
    this.opCount = ops.length
    const lineBreaks = new Set<string>()
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i]
      const next = ops[i + 1]
      const lineBreak = op.tag === "insert" ? op.value === "\n" : lineBreaks.has(nodeIdKey(op.target))
      if (lineBreak && op.tag === "insert") lineBreaks.add(nodeIdKey(op.id))
      if (lineBreak || next?.tag !== op.tag ||
          (op.tag === "insert" && next.tag === "insert" && op.id.replica !== next.id.replica)) {
        this.stops.push(i + 1)
      }
    }
  }

  /** Reconstruct exact document text at causal op index `opIndex` (`0..opCount`). */
  textAt(opIndex: number): string {
    const k = Math.max(0, Math.min(opIndex, this.opCount))
    const cached = this.textCache.get(k)
    if (cached !== undefined) return cached

    const text = replayOpsAt(this.ops, k)
    // Keep hot slider positions without retaining every snapshot during a long drag.
    if (this.textCache.size >= 8) this.textCache.delete(this.textCache.keys().next().value!)
    this.textCache.set(k, text)
    return text
  }

  /** Previous line/edit milestone strictly before `opIndex`. */
  prevStop(opIndex: number): number {
    for (let i = this.stops.length - 1; i >= 0; i--) {
      if (this.stops[i] < opIndex) return this.stops[i]
    }
    return 0
  }

  /** Next line/edit milestone strictly after `opIndex`. */
  nextStop(opIndex: number): number {
    for (let i = 0; i < this.stops.length; i++) {
      if (this.stops[i] > opIndex) return this.stops[i]
    }
    return this.opCount
  }
}
