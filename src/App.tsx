import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { flushSync } from "react-dom"
import type { CursorAnchor, FugueDoc } from "fugue-lemmascript"
import { generateRoomId, sanitizeRoomId } from "../shared/protocol"
import { OpTimeline, diffLines } from "./history"
import { cursorPosition, indentLines, insertNewline, lineStarts, type EditorEdit } from "./editor"
import { LineNumbers } from "./LineNumbers"
import { RoomClient } from "./sync"

type Theme = "light" | "dark"
type Monaco = typeof import("./monaco")

function initialEditor(): "basic" | "loading" {
  return new URLSearchParams(window.location.search).get("editor") === "basic" ? "basic" : "loading"
}

function initialLanguage(mode: Monaco, roomId: string) {
  const params = new URLSearchParams(window.location.search)
  const preset = mode.resolveLanguage(params.get("lang") ?? params.get("language"))
  if (preset) return preset
  try {
    return mode.resolveLanguage(localStorage.getItem(`cocode:language:${roomId}`))
  } catch {
    // Language presets also work with browser storage disabled.
    return undefined
  }
}

function roomUrl(language?: string) {
  const url = new URL(window.location.href)
  url.searchParams.delete("language")
  if (language) url.searchParams.set("lang", language)
  else url.searchParams.delete("lang")
  return url
}

const icons = {
  moon: "M20.5 14A9 9 0 0 1 10 3.5 8.8 8.8 0 1 0 20.5 14Z",
  sun: "M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5",
  plus: "M12 4v16M4 12h16",
  link: "M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7",
  check: "m4 12 5 5L20 6",
  history: "M3 5v5h5M3.5 10a9 9 0 1 1 2 8M12 7v5l3.5 2",
}

function Icon({ name }: { name: keyof typeof icons }) {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={icons[name]} />
    </svg>
  )
}

function resolveRoomIdFromLocation(): string | null {
  const hash = window.location.hash.replace(/^#/, "").trim()
  if (hash) return sanitizeRoomId(hash)
  const path = window.location.pathname.replace(/^\/+|\/+$/g, "")
  if (path && !path.startsWith("api/")) {
    return sanitizeRoomId(path)
  }
  return null
}

function resolveInitialRoomId(): string {
  const hash = window.location.hash.replace(/^#/, "").trim()
  if (hash) {
    const clean = sanitizeRoomId(hash)
    if (window.location.hash !== `#${clean}`) {
      window.history.replaceState(null, "", `#${clean}`)
    }
    return clean
  }
  const path = window.location.pathname.replace(/^\/+|\/+$/g, "")
  if (path && !path.startsWith("api/")) {
    return sanitizeRoomId(path)
  }
  const fresh = generateRoomId()
  window.history.replaceState(null, "", `#${fresh}`)
  return fresh
}

interface DualRangeSliderProps {
  max: number
  from: number
  to: number
  onChangeFrom: (next: number) => void
  onChangeTo: (next: number) => void
}

function DualRangeSlider({ max, from, to, onChangeFrom, onChangeTo }: DualRangeSliderProps) {
  const trackRef = useRef<HTMLDivElement | null>(null)
  const [dragging, setDragging] = useState<{ which: "a" | "b"; ratio: number } | null>(null)

  const latestRef = useRef({ max, from, to, onChangeFrom, onChangeTo })
  latestRef.current = { max, from, to, onChangeFrom, onChangeTo }

  function ratioFromClientX(clientX: number): number {
    const el = trackRef.current
    if (!el) return 0
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0) return 0
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
  }

  function updateFromPointer(which: "a" | "b", clientX: number) {
    const { max: m, from: curFrom, to: curTo, onChangeFrom: setF, onChangeTo: setT } =
      latestRef.current
    if (m <= 0) return
    const rawRatio = ratioFromClientX(clientX)
    if (which === "a") {
      const maxRatio = curTo / m
      const clampedRatio = Math.min(rawRatio, maxRatio)
      setDragging({ which: "a", ratio: clampedRatio })
      const next = Math.min(Math.round(clampedRatio * m), curTo)
      if (next !== curFrom) setF(next)
    } else {
      const minRatio = curFrom / m
      const clampedRatio = Math.max(rawRatio, minRatio)
      setDragging({ which: "b", ratio: clampedRatio })
      const next = Math.max(Math.round(clampedRatio * m), curFrom)
      if (next !== curTo) setT(next)
    }
  }

  useEffect(() => {
    if (!dragging) return
    const which = dragging.which
    const onMove = (e: PointerEvent) => {
      updateFromPointer(which, e.clientX)
    }
    const onUp = () => {
      setDragging(null)
    }
    window.addEventListener("pointermove", onMove)
    window.addEventListener("pointerup", onUp)
    window.addEventListener("pointercancel", onUp)
    return () => {
      window.removeEventListener("pointermove", onMove)
      window.removeEventListener("pointerup", onUp)
      window.removeEventListener("pointercancel", onUp)
    }
  }, [dragging?.which])

  function startDrag(which: "a" | "b", e: React.PointerEvent) {
    e.preventDefault()
    e.stopPropagation()
    updateFromPointer(which, e.clientX)
  }

  function handleTrackPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (max <= 0) return
    const ratio = ratioFromClientX(e.clientX)
    const fromRatio = from / max
    const toRatio = to / max
    const distA = Math.abs(ratio - fromRatio)
    const distB = Math.abs(ratio - toRatio)
    const which: "a" | "b" =
      distA < distB ? "a" : distB < distA ? "b" : ratio <= fromRatio ? "a" : "b"
    startDrag(which, e)
  }

  const fromPct =
    dragging?.which === "a" ? dragging.ratio * 100 : max > 0 ? (from / max) * 100 : 0
  const toPct =
    dragging?.which === "b" ? dragging.ratio * 100 : max > 0 ? (to / max) * 100 : 100

  return (
    <div ref={trackRef} className="dual-range" onPointerDown={handleTrackPointerDown}>
      <div className="dual-range-track">
        <div
          className="dual-range-fill"
          style={{ left: `${fromPct}%`, right: `${100 - toPct}%` }}
        />
      </div>
      <button
        type="button"
        role="slider"
        aria-label="Diff start point A"
        aria-valuemin={0}
        aria-valuemax={to}
        aria-valuenow={from}
        className={dragging?.which === "a" ? "dual-thumb active" : "dual-thumb"}
        style={{
          left: `${fromPct}%`,
          zIndex: dragging?.which === "a" ? 6 : from === to && from > 0 ? 5 : 3,
        }}
        onPointerDown={(e) => startDrag("a", e)}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft") onChangeFrom(Math.max(0, from - 1))
          if (e.key === "ArrowRight") onChangeFrom(Math.min(to, from + 1))
        }}
      >
        A
      </button>
      <button
        type="button"
        role="slider"
        aria-label="Diff end point B"
        aria-valuemin={from}
        aria-valuemax={max}
        aria-valuenow={to}
        className={dragging?.which === "b" ? "dual-thumb active" : "dual-thumb"}
        style={{ left: `${toPct}%`, zIndex: dragging?.which === "b" ? 6 : 4 }}
        onPointerDown={(e) => startDrag("b", e)}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft") onChangeTo(Math.max(from, to - 1))
          if (e.key === "ArrowRight") onChangeTo(Math.min(max, to + 1))
        }}
      >
        B
      </button>
    </div>
  )
}

export default function App() {
  const [roomId, setRoomId] = useState<string>(() => resolveInitialRoomId())
  const [theme, setTheme] = useState<Theme>(() => {
    if (typeof localStorage !== "undefined" && localStorage.getItem("cocode:theme") === "dark") {
      return "dark"
    }
    return "light"
  })
  const [copied, setCopied] = useState(false)
  const [mode, setMode] = useState<"basic" | "loading" | Monaco>(initialEditor)
  const monacoHost = useRef<HTMLDivElement | null>(null)
  const monacoRef = useRef<ReturnType<Monaco["mountMonaco"]> | null>(null)
  const [language, setLanguage] = useState("plaintext")
  const [caret, setCaret] = useState(0)
  const releaseTab = useRef(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [fromIdx, setFromIdx] = useState(0)
  const [toIdx, setToIdx] = useState(0)

  const [, setVersion] = useState(0)
  const [composingText, setComposingText] = useState<string | null>(null)
  const isComposingRef = useRef(false)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const pendingSelectionRef = useRef<{
    start: CursorAnchor
    end: CursorAnchor
    direction?: HTMLTextAreaElement["selectionDirection"]
  } | null>(null)
  const lastSelectionRef = useRef<{ start: number; end: number }>({ start: 0, end: 0 })
  const pendingInputHintRef = useRef<{
    prevSelectionStart: number
    prevSelectionEnd: number
    inputType?: string
  } | null>(null)
  const compStartSelectionRef = useRef<{ start: number; end: number } | null>(null)
  const clientRef = useRef<RoomClient | null>(null)

  useEffect(() => {
    if (mode !== "loading") return
    import("./monaco").then(setMode).catch(() => setMode("basic"))
  }, [mode])

  // Apply Light/Dark theme attribute
  useEffect(() => {
    document.documentElement.dataset.theme = theme
    monacoRef.current?.setTheme(theme)
    try {
      localStorage.setItem("cocode:theme", theme)
    } catch {
      // ignore
    }
  }, [theme])

  // Keep roomId in sync when the user navigates via URL hash or browser Back/Forward
  useEffect(() => {
    const onLocationChange = () => {
      const next = resolveRoomIdFromLocation()
      if (next) {
        setRoomId((prev) => (prev === next ? prev : next))
      }
    }
    window.addEventListener("hashchange", onLocationChange)
    window.addEventListener("popstate", onLocationChange)
    return () => {
      window.removeEventListener("hashchange", onLocationChange)
      window.removeEventListener("popstate", onLocationChange)
    }
  }, [])

  // Connect RoomClient for the active room
  useEffect(() => {
    const client = new RoomClient(roomId, {
      onBeforeRemoteApply: (doc: FugueDoc) => {
        if (monacoRef.current) return monacoRef.current.beforeRemoteApply()
        const el = textareaRef.current
        if (!el || document.activeElement !== el) {
          pendingSelectionRef.current = null
          return
        }
        const hasSelection = el.selectionStart !== el.selectionEnd
        pendingSelectionRef.current = {
          start: doc.createAnchor(
            doc.utf16ToOffset(el.selectionStart),
            hasSelection ? "left" : "right",
          ),
          end: doc.createAnchor(doc.utf16ToOffset(el.selectionEnd), "right"),
          direction: el.selectionDirection,
        }
      },
      onAfterRemoteApply: (_doc: FugueDoc, textChanged: boolean) => {
        if (monacoRef.current) return monacoRef.current.afterRemoteApply(textChanged)
        if (!textChanged) {
          pendingSelectionRef.current = null
        } else {
          // Commit updated text and restore caret synchronously before the next
          // local keystroke can diff stale textarea DOM text against the new FugueDoc!
          flushSync(() => setVersion((v) => v + 1))
        }
      },
      onChange: () => {
        setVersion((v) => v + 1)
      },
    })
    clientRef.current = client
    pendingInputHintRef.current = null
    pendingSelectionRef.current = null
    lastSelectionRef.current = { start: 0, end: 0 }
    setCaret(0)
    releaseTab.current = false
    isComposingRef.current = false
    setComposingText(null)
    setHistoryOpen(false)
    setVersion((v) => v + 1)

    return () => {
      client.destroy()
      if (clientRef.current === client) {
        clientRef.current = null
      }
    }
  }, [roomId])

  useEffect(() => {
    if (typeof mode === "string" || !monacoHost.current || !clientRef.current) return
    const preset = initialLanguage(mode, roomId)
    const id = preset ?? "plaintext"
    const binding = mode.mountMonaco(monacoHost.current, clientRef.current, setCaret, theme, id)
    monacoRef.current = binding
    setLanguage(id)
    // Keep the address bar and Copy link in sync without adding a history entry.
    const url = roomUrl(preset)
    if (url.href !== window.location.href) window.history.replaceState(null, "", url)
    return () => {
      monacoRef.current = null
      binding.dispose()
    }
  }, [mode, roomId])

  function changeLanguage(id: string) {
    monacoRef.current?.setLanguage(id)
    setLanguage(id)
    window.history.replaceState(null, "", roomUrl(id))
    try {
      localStorage.setItem(`cocode:language:${roomId}`, id)
    } catch {
      // Keep the current choice in memory.
    }
  }

  const client = clientRef.current
  const text = client ? client.doc.toString() : ""
  const displayText = composingText ?? text
  const starts = useMemo(() => lineStarts(displayText), [displayText])
  const { line, column } = cursorPosition(displayText, starts, caret)
  const opCount = client ? client.doc.getOpLogLength() : 0

  function recordSelection(el: HTMLTextAreaElement) {
    lastSelectionRef.current = { start: el.selectionStart, end: el.selectionEnd }
    setCaret(el.selectionDirection === "backward" ? el.selectionStart : el.selectionEnd)
  }

  // Restore anchored cursor/selection cleanly after remote CRDT edits or local undo/redo render
  useLayoutEffect(() => {
    const pending = pendingSelectionRef.current
    const el = textareaRef.current
    const activeClient = clientRef.current
    if (!pending || !el || !activeClient || document.activeElement !== el) return
    pendingSelectionRef.current = null
    const start = activeClient.doc.offsetToUtf16(activeClient.doc.resolveAnchor(pending.start))
    const end = activeClient.doc.offsetToUtf16(activeClient.doc.resolveAnchor(pending.end))
    const clampedEnd = Math.max(start, end)
    el.setSelectionRange(start, clampedEnd, pending.direction)
    recordSelection(el)
  }, [text])

  // Native `beforeinput` listener captures exact pre-edit selection & inputType for ALL browser edits
  // (including Backspace / Delete, which React's synthetic `onBeforeInput` does not fire for).
  useEffect(() => {
    const el = textareaRef.current
    if (!el || historyOpen) return
    const onNativeBeforeInput = (ev: InputEvent) => {
      if (isComposingRef.current || ev.isComposing) return
      // Software keyboards can send beforeinput without a corresponding Enter keydown.
      if (ev.inputType === "insertLineBreak" && ev.cancelable) {
        ev.preventDefault()
        applyCommand(el, insertNewline(el.value, el.selectionStart, el.selectionEnd))
        return
      }
      pendingInputHintRef.current = {
        prevSelectionStart: el.selectionStart,
        prevSelectionEnd: el.selectionEnd,
        inputType: typeof ev.inputType === "string" ? ev.inputType : undefined,
      }
    }
    el.addEventListener("beforeinput", onNativeBeforeInput)
    return () => {
      el.removeEventListener("beforeinput", onNativeBeforeInput)
    }
  }, [historyOpen, roomId, mode])

  // Build fast random-access OpTimeline lazily only when Diff mode is open
  const timeline = useMemo(() => {
    if (!historyOpen || !client) return null
    return new OpTimeline(client.doc.getOpLog())
  }, [historyOpen, opCount, roomId])

  const maxOp = timeline ? timeline.opCount : 0
  const clampedFrom = Math.max(0, Math.min(fromIdx, maxOp))
  const clampedTo = Math.max(clampedFrom, Math.min(toIdx, maxOp))

  const textFrom = timeline ? timeline.textAt(clampedFrom) : ""
  const textTo = timeline ? timeline.textAt(clampedTo) : ""
  const { diffParts, added, removed } = useMemo(() => {
    let added = 0
    let removed = 0
    const diffParts = diffLines(textFrom, textTo).map(({ kind, text }) => {
      const lines = (text.match(/\n/g)?.length ?? 0) + (text.endsWith("\n") ? 0 : 1)
      if (kind === "add") added += lines
      if (kind === "del") removed += lines
      const sign = kind === "add" ? "+" : kind === "del" ? "−" : " "
      return { kind, text, signs: (sign + "\n").repeat(lines) }
    })
    return { diffParts, added, removed }
  }, [textFrom, textTo])

  function openHistory() {
    if (!client) return
    const total = client.doc.getOpLogLength()
    setFromIdx(0)
    setToIdx(total)
    setHistoryOpen(true)
  }

  function handleCopyLink() {
    const url = window.location.href
    navigator.clipboard?.writeText(url).then(
      () => {
        setCopied(true)
        window.setTimeout(() => setCopied(false), 1600)
      },
      () => {
        // Clipboard API unavailable
      },
    )
  }

  function handleNewRoom() {
    const fresh = generateRoomId()
    const url = roomUrl()
    url.hash = fresh
    window.history.pushState(null, "", url)
    setRoomId(fresh)
  }

  function applyCommand(el: HTMLTextAreaElement, edit: EditorEdit) {
    if (!edit.changes.length) return
    const { selectionDirection, scrollTop, scrollLeft } = el
    pendingInputHintRef.current = null
    pendingSelectionRef.current = null
    flushSync(() => clientRef.current?.applyChanges(edit.changes))
    el.setSelectionRange(edit.start, edit.end, selectionDirection)
    // Programmatic selection changes don't scroll the caret like native Enter does.
    if (edit.changes[0].insert.startsWith("\n")) {
      const style = getComputedStyle(el)
      const row = lineStarts(el.value.slice(0, edit.end)).length - 1
      const height = parseFloat(style.lineHeight)
      const top = row * height
      const bottom = top + height + parseFloat(style.paddingTop) + parseFloat(style.paddingBottom)
      el.scrollTop = Math.max(bottom - el.clientHeight, Math.min(top, scrollTop))
      el.scrollLeft = 0
    } else {
      el.scrollTop = scrollTop
      el.scrollLeft = scrollLeft
    }
    recordSelection(el)
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (!client || isComposingRef.current || e.nativeEvent.isComposing) return
    const el = e.currentTarget
    recordSelection(el)
    if (e.key === "Shift") return
    const letTabThrough = releaseTab.current
    releaseTab.current = e.key === "Escape"
    if (e.altKey) return
    if (!e.metaKey && !e.ctrlKey) {
      const { value, selectionStart, selectionEnd } = el
      if (e.key === "Tab" && !letTabThrough) {
        e.preventDefault()
        applyCommand(el, indentLines(value, selectionStart, selectionEnd, e.shiftKey))
      } else if (e.key === "Enter") {
        e.preventDefault()
        applyCommand(el, insertNewline(value, selectionStart, selectionEnd))
      }
      return
    }

    const key = e.key.toLowerCase()
    if (key !== "z" && key !== "y") return
    e.preventDefault()
    const prevText = client.doc.toString()
    const { caretAnchor } = key === "z" && !e.shiftKey ? client.undo() : client.redo()
    if (caretAnchor && client.doc.toString() !== prevText) {
      pendingSelectionRef.current = { start: caretAnchor, end: caretAnchor }
    }
  }

  const recoveryText = client?.rejectedRecoveryText ?? ""
  const noticeMessage = client?.error ?? client?.storageWarning ?? null
  const displayStatus = client?.displayStatus ?? "connecting"

  return (
    <>
      <header className="app-header">
        <h1><img src="/code.svg" alt="" width="30" height="30" />cocode</h1>
        <button
          type="button"
          className="action theme-toggle"
          title={theme === "light" ? "Switch to dark mode" : "Switch to light mode"}
          onClick={() => setTheme((t) => (t === "light" ? "dark" : "light"))}
        >
          <Icon name={theme === "light" ? "moon" : "sun"} />
        </button>
        <button
          type="button"
          className="action new-room"
          title="Start a fresh room"
          aria-label="New room"
          onClick={handleNewRoom}
        >
          <Icon name="plus" />
          <span>New room</span>
        </button>
        <button type="button" className="action primary copy-link" onClick={handleCopyLink}>
          <Icon name={copied ? "check" : "link"} />
          {copied ? "Copied" : "Copy link"}
        </button>
      </header>
      {(noticeMessage || recoveryText.length > 0) && (
        <div className="notice-banner" role="alert">
          <span>{noticeMessage ?? "Unsaved rejected text preserved for recovery."}</span>
          {recoveryText.length > 0 && (
            <button
              type="button"
              className="action"
              onClick={() => navigator.clipboard?.writeText(recoveryText)}
            >
              Copy unsaved text
            </button>
          )}
          <button
            type="button"
            className="action"
            onClick={() => client?.clearNotice()}
          >
            Dismiss
          </button>
        </div>
      )}
      <main className="editor-shell">
        {mode !== "basic" ? (
          <div className="editor-frame" key={roomId} hidden={historyOpen}>
            <div className="monaco-host" ref={monacoHost} />
            {mode === "loading" && <span className="editor-loading" role="status">Loading editor…</span>}
          </div>
        ) : (
          <div className="editor-frame" key={roomId} hidden={historyOpen}>
            <LineNumbers editor={textareaRef} count={starts.length} active={line} />
            <span id="editor-help" hidden>
              Tab indents. Shift and Tab outdent. Press Escape then Tab to leave the editor.
            </span>
            <textarea
              ref={textareaRef}
              className="textarea"
              value={displayText}
              aria-label="Collaborative code editor"
              aria-describedby="editor-help"
              placeholder="Type or paste code…"
              wrap="off"
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              autoComplete="off"
              onKeyDown={handleKeyDown}
              onSelect={(e) => recordSelection(e.currentTarget)}
              onFocus={(e) => recordSelection(e.currentTarget)}
              onBlur={() => { releaseTab.current = false }}
              onCompositionStart={(e) => {
                isComposingRef.current = true
                compStartSelectionRef.current = {
                  start: e.currentTarget.selectionStart,
                  end: e.currentTarget.selectionEnd,
                }
                pendingInputHintRef.current = null
                setComposingText(e.currentTarget.value)
                clientRef.current?.setComposing(true)
              }}
              onCompositionEnd={(e) => {
                isComposingRef.current = false
                const el = e.currentTarget
                const finalValue = el.value
                const compSel = compStartSelectionRef.current
                compStartSelectionRef.current = null
                setComposingText(null)
                clientRef.current?.applyTextEdit(
                  finalValue,
                  compSel
                    ? {
                        prevSelectionStart: compSel.start,
                        prevSelectionEnd: compSel.end,
                        inputType: "insertFromComposition",
                        nextSelectionStart: el.selectionStart,
                        nextSelectionEnd: el.selectionEnd,
                      }
                    : undefined,
                )
                recordSelection(el)
                clientRef.current?.setComposing(false)
              }}
              onChange={(e) => {
                pendingSelectionRef.current = null
                if (isComposingRef.current) {
                  recordSelection(e.currentTarget)
                  setComposingText(e.target.value)
                  return
                }
                const el = e.target
                const captured = pendingInputHintRef.current
                pendingInputHintRef.current = null
                const prevSel = captured ?? {
                  prevSelectionStart: lastSelectionRef.current.start,
                  prevSelectionEnd: lastSelectionRef.current.end,
                }
                clientRef.current?.applyTextEdit(el.value, {
                  ...prevSel,
                  nextSelectionStart: el.selectionStart,
                  nextSelectionEnd: el.selectionEnd,
                })
                recordSelection(el)
              }}
            />
          </div>
        )}
        {historyOpen && timeline && (
          <>
            <div className="diff-view" role="region" aria-label="Line-by-line diff" tabIndex={0}>
              {diffParts.length === 0 ? (
                <span className="diff-empty">Both revisions are empty.</span>
              ) : (
                <div className="diff-lines">
                  {diffParts.map(({ kind, text, signs }, i) => (
                    <div key={i} className={`diff-block diff-${kind}`}>
                      <span className="diff-sign" aria-hidden="true">{signs}</span>
                      <span>
                        {text}
                        {kind !== "equal" && !text.endsWith("\n") && (
                          <span className="no-newline">No final newline</span>
                        )}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div className="history-bar">
              <div className="history-meta">
                <strong>Compare revisions</strong>
                <div className="history-actions">
                  {textFrom !== text && (
                    <button
                      type="button"
                      className="action"
                      onClick={() => {
                        client?.applyText(textFrom)
                        monacoRef.current?.refresh()
                        setHistoryOpen(false)
                      }}
                    >
                      Restore A
                    </button>
                  )}
                  <button
                    type="button"
                    className="action primary"
                    onClick={() => setHistoryOpen(false)}
                  >
                    Done
                  </button>
                </div>
              </div>

              <DualRangeSlider
                max={maxOp}
                from={clampedFrom}
                to={clampedTo}
                onChangeFrom={(next) => setFromIdx(Math.min(next, clampedTo))}
                onChangeTo={(next) => setToIdx(Math.max(next, clampedFrom))}
              />

              <div className="history-endpoints">
                <span className="endpoint-group">
                  <button
                    type="button"
                    className="step-btn"
                    title="Previous line or edit"
                    aria-label="Step A back one line or edit"
                    disabled={clampedFrom <= 0}
                    onClick={() => setFromIdx(timeline.prevStop(clampedFrom))}
                  >
                    ‹
                  </button>
                  <span>
                    <strong>A:</strong> {clampedFrom === 0 ? "Start" : `op ${clampedFrom}`}
                  </span>
                  <button
                    type="button"
                    className="step-btn"
                    title="Next line or edit"
                    aria-label="Step A forward one line or edit"
                    disabled={clampedFrom >= clampedTo}
                    onClick={() => setFromIdx(Math.min(clampedTo, timeline.nextStop(clampedFrom)))}
                  >
                    ›
                  </button>
                </span>
                <span className="endpoint-group">
                  <button
                    type="button"
                    className="step-btn"
                    title="Previous line or edit"
                    aria-label="Step B back one line or edit"
                    disabled={clampedTo <= clampedFrom}
                    onClick={() => setToIdx(Math.max(clampedFrom, timeline.prevStop(clampedTo)))}
                  >
                    ‹
                  </button>
                  <span>
                    <strong>B:</strong> {clampedTo === maxOp ? "Current" : `op ${clampedTo}`}
                  </span>
                  <button
                    type="button"
                    className="step-btn"
                    title="Next line or edit"
                    aria-label="Step B forward one line or edit"
                    disabled={clampedTo >= maxOp}
                    onClick={() => setToIdx(timeline.nextStop(clampedTo))}
                  >
                    ›
                  </button>
                </span>
              </div>
            </div>
          </>
        )}

        <footer className="status-bar">
          {historyOpen ? (
            <span className="changes">
              <span className="added" title="Lines added">+{added}</span>
              <span className="removed" title="Lines removed">−{removed}</span>
            </span>
          ) : (
            <div className="editor-status">
              <span className="position" aria-label="Cursor position">Ln {line}, Col {column}</span>
              {typeof mode !== "string" && (
                <select
                  className="language-picker"
                  aria-label="Language"
                  title="Choose a language for this editor and include it in copied links"
                  value={language}
                  onChange={e => changeLanguage(e.currentTarget.value)}
                >
                  {mode.languageOptions.map(({ id, name }) => (
                    <option key={id} value={id}>{name}</option>
                  ))}
                </select>
              )}
            </div>
          )}
          <div className="room-status">
            <span className="peer-status" title={`Room #${roomId} (${displayStatus})`}>
              <span className={`dot ${displayStatus}`} />
              {displayStatus === "offline"
                ? "offline"
                : displayStatus === "syncing"
                  ? "syncing"
                  : `${client?.peers ?? 1} ${(client?.peers ?? 1) === 1 ? "peer" : "peers"}`}
            </span>
            <span className="divider" aria-hidden="true" />
            <button
              type="button"
              className="action diff-toggle"
              aria-pressed={historyOpen}
              title="Compare revisions"
              disabled={opCount === 0}
              onClick={() => (historyOpen ? setHistoryOpen(false) : openHistory())}
            >
              <Icon name="history" />
              Diff
            </button>
          </div>
        </footer>
      </main>
    </>
  )
}
