const INDENT = "  "

/** Offsets refer to the original textarea value, in UTF-16 units. */
export interface TextChange {
  from: number
  to: number
  insert: string
}

export interface EditorEdit {
  changes: TextChange[]
  start: number
  end: number
}

export function lineStarts(text: string): number[] {
  const starts = [0]
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) {
    starts.push(i + 1)
  }
  return starts
}

/** One-based line and column. Count a surrogate pair once and expand literal tabs. */
export function cursorPosition(text: string, starts: number[], caret: number) {
  let low = 0
  let high = starts.length
  while (high - low > 1) {
    const mid = (low + high) >>> 1
    if (starts[mid] <= caret) low = mid
    else high = mid
  }
  let width = 0
  for (const c of text.slice(starts[low], caret)) {
    width += c === "\t" ? INDENT.length - (width % INDENT.length) : 1
  }
  return { line: low + 1, column: width + 1 }
}

function startOfLine(text: string, offset: number): number {
  return offset === 0 ? 0 : text.lastIndexOf("\n", offset - 1) + 1
}

function replaceSelection(start: number, end: number, insert: string): EditorEdit {
  const caret = start + insert.length
  return { changes: [{ from: start, to: end, insert }], start: caret, end: caret }
}

export function insertNewline(text: string, start: number, end: number): EditorEdit {
  const prefix = text.slice(startOfLine(text, start), start)
  const indent = prefix.match(/^[ \t]+/)?.[0] ?? ""
  const extra = /[({\[]$/.test(prefix.trimEnd()) ? INDENT : ""
  return replaceSelection(start, end, "\n" + indent + extra)
}

function indentWidth(text: string, from: number): number {
  if (text.startsWith(INDENT, from)) return INDENT.length
  return text[from] === " " || text[from] === "\t" ? 1 : 0
}

/** Leave code untouched so peer operations keep their original Fugue anchors. */
export function indentLines(text: string, start: number, end: number, outdent: boolean): EditorEdit {
  if (start === end && !outdent) return replaceSelection(start, end, INDENT)

  const changes: TextChange[] = []
  let nextStart = start
  let nextEnd = end
  let from = startOfLine(text, start)
  const insert = outdent ? "" : INDENT
  // A selection ending at column one excludes that last line.
  do {
    const remove = outdent ? indentWidth(text, from) : 0
    if (remove || insert) {
      changes.push({ from, to: from + remove, insert })
      if (from <= start) nextStart += insert.length - Math.min(remove, start - from)
      nextEnd += insert.length - Math.min(remove, end - from)
    }
    from = text.indexOf("\n", from) + 1
  } while (from > 0 && from < end)

  return { changes, start: nextStart, end: nextEnd }
}
