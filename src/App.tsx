import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { flushSync } from "react-dom"
import type { CursorAnchor, FugueDoc } from "fugue-lemmascript"
import { generateRoomId, sanitizeRoomId } from "../shared/protocol"
import {
  OpTimeline,
  countChars,
  countWords,
  diffWords,
} from "./counter"
import { RoomClient } from "./sync"

type Theme = "light" | "dark"

const icons = {
  moon: "M20.5 14A9 9 0 0 1 10 3.5 8.8 8.8 0 1 0 20.5 14Z",
  sun: "M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5",
  plus: "M12 4v16M4 12h16",
  link: "M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7",
  check: "m4 12 5 5L20 6",
  history: "M3 5v5h5M3.5 10a9 9 0 1 1 2 8M12 7v5l3.5 2",
  chevron: "m6 9 6 6 6-6",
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

function formatDelta(n: number): { text: string; cls: string } {
  if (n > 0) return { text: `+${n}`, cls: "delta-pos" }
  if (n < 0) return { text: `${n}`, cls: "delta-neg" }
  return { text: "0", cls: "delta-zero" }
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
    if (typeof localStorage !== "undefined" && localStorage.getItem("cocount:theme") === "dark") {
      return "dark"
    }
    return "light"
  })
  const [copied, setCopied] = useState(false)
  const [wordTarget, setWordTarget] = useState<number | null>(() => {
    if (typeof localStorage === "undefined") return null
    const raw = localStorage.getItem("cocount:wordTarget")
    const n = raw ? Number(raw) : NaN
    return Number.isInteger(n) && n > 0 ? n : null
  })
  const [editingTarget, setEditingTarget] = useState(false)
  const [targetDraft, setTargetDraft] = useState("")

  // History / word-by-word diff slider state
  const [historyOpen, setHistoryOpen] = useState(false)
  const [fromIdx, setFromIdx] = useState(0)
  const [toIdx, setToIdx] = useState(0)

  const [, setVersion] = useState(0)
  const [composingText, setComposingText] = useState<string | null>(null)
  const isComposingRef = useRef(false)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const pendingSelectionRef = useRef<{ start: CursorAnchor; end: CursorAnchor } | null>(null)
  const lastSelectionRef = useRef<{ start: number; end: number }>({ start: 0, end: 0 })
  const pendingInputHintRef = useRef<{
    prevSelectionStart: number
    prevSelectionEnd: number
    inputType?: string
  } | null>(null)
  const compStartSelectionRef = useRef<{ start: number; end: number } | null>(null)
  const clientRef = useRef<RoomClient | null>(null)

  // Apply Light/Dark theme attribute
  useEffect(() => {
    document.documentElement.dataset.theme = theme
    try {
      localStorage.setItem("cocount:theme", theme)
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
        }
      },
      onAfterRemoteApply: (_doc: FugueDoc, textChanged: boolean) => {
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

  const client = clientRef.current
  const text = client ? client.doc.toString() : ""
  const displayText = composingText ?? text
  const words = countWords(displayText)
  const chars = countChars(displayText)
  const opCount = client ? client.doc.getOpLogLength() : 0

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
    el.setSelectionRange(start, clampedEnd)
    lastSelectionRef.current = { start, end: clampedEnd }
  }, [text])

  // Native `beforeinput` listener captures exact pre-edit selection & inputType for ALL browser edits
  // (including Backspace / Delete, which React's synthetic `onBeforeInput` does not fire for).
  useEffect(() => {
    const el = textareaRef.current
    if (!el || historyOpen) return
    const onNativeBeforeInput = (ev: InputEvent) => {
      if (isComposingRef.current) return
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
  }, [historyOpen, roomId])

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
  const wordsFrom = countWords(textFrom)
  const wordsTo = countWords(textTo)
  const charsFrom = countChars(textFrom)
  const charsTo = countChars(textTo)

  const diffParts = useMemo(() => {
    if (!historyOpen || !timeline) return []
    return diffWords(textFrom, textTo)
  }, [historyOpen, timeline, textFrom, textTo])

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
    window.location.hash = `#${fresh}`
    setRoomId(fresh)
  }

  function commitWordTarget() {
    const parsed = Number(targetDraft.trim())
    const next = Number.isInteger(parsed) && parsed > 0 ? parsed : null
    setWordTarget(next)
    setEditingTarget(false)
    try {
      if (next !== null) localStorage.setItem("cocount:wordTarget", String(next))
      else localStorage.removeItem("cocount:wordTarget")
    } catch {
      // ignore
    }
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (!client) return
    const mod = e.metaKey || e.ctrlKey
    if (!mod) return
    const key = e.key.toLowerCase()
    if (key === "z" && !e.shiftKey) {
      e.preventDefault()
      const prevText = client.doc.toString()
      const { ops, caretAnchor } = client.undo()
      if (ops.length > 0 && client.doc.toString() !== prevText) {
        pendingSelectionRef.current = caretAnchor ? { start: caretAnchor, end: caretAnchor } : null
      }
    } else if ((key === "z" && e.shiftKey) || key === "y") {
      e.preventDefault()
      const prevText = client.doc.toString()
      const { ops, caretAnchor } = client.redo()
      if (ops.length > 0 && client.doc.toString() !== prevText) {
        pendingSelectionRef.current = caretAnchor ? { start: caretAnchor, end: caretAnchor } : null
      }
    }
  }

  const wordDelta = timeline ? formatDelta(wordsTo - wordsFrom) : null
  const charDelta = timeline ? formatDelta(charsTo - charsFrom) : null
  const overTarget = wordTarget !== null && words > wordTarget
  const recoveryText = client?.rejectedRecoveryText ?? ""
  const noticeMessage = client?.error ?? client?.storageWarning ?? null
  const displayStatus = client?.displayStatus ?? "connecting"

  return (
    <>
      <header className="app-header">
        <h1><img src="/tally.svg" alt="" width="30" height="30" />cocount</h1>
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
        {historyOpen ? (
          <div className="diff-view" aria-label="Word-by-word diff between selected revisions">
            {diffParts.length === 0 ? (
              <span className="diff-empty">Both revisions are empty.</span>
            ) : (
              diffParts.map((part, i) =>
                part.kind === "add" ? (
                  <ins key={i} className="diff-add">
                    {part.text}
                  </ins>
                ) : part.kind === "del" ? (
                  <del key={i} className="diff-del">
                    {part.text}
                  </del>
                ) : (
                  <span key={i}>{part.text}</span>
                ),
              )
            )}
          </div>
        ) : (
          <textarea
            key={roomId}
            ref={textareaRef}
            className="textarea"
            rows={8}
            value={displayText}
            aria-label="Collaborative text area"
            placeholder="Type or paste your text…"
            onKeyDown={(e) => {
              lastSelectionRef.current = {
                start: e.currentTarget.selectionStart,
                end: e.currentTarget.selectionEnd,
              }
              handleKeyDown(e)
            }}
            onSelect={(e) => {
              lastSelectionRef.current = {
                start: e.currentTarget.selectionStart,
                end: e.currentTarget.selectionEnd,
              }
            }}
            onClick={(e) => {
              lastSelectionRef.current = {
                start: e.currentTarget.selectionStart,
                end: e.currentTarget.selectionEnd,
              }
            }}
            onFocus={(e) => {
              lastSelectionRef.current = {
                start: e.currentTarget.selectionStart,
                end: e.currentTarget.selectionEnd,
              }
            }}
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
              lastSelectionRef.current = { start: el.selectionStart, end: el.selectionEnd }
              clientRef.current?.setComposing(false)
            }}
            onChange={(e) => {
              pendingSelectionRef.current = null
              if (isComposingRef.current) {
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
              lastSelectionRef.current = { start: el.selectionStart, end: el.selectionEnd }
            }}
          />
        )}
        {historyOpen && timeline && wordDelta && charDelta && (
          <div className="history-bar">
            <div className="history-meta">
              <div className="history-deltas">
                <span>
                  <strong>Words:</strong> {wordsFrom} → {wordsTo}{" "}
                  <span className={wordDelta.cls}>({wordDelta.text})</span>
                </span>
                <span>
                  <strong>Characters:</strong> {charsFrom} → {charsTo}{" "}
                  <span className={charDelta.cls}>({charDelta.text})</span>
                </span>
              </div>
              <div className="history-actions">
                {textFrom !== text && (
                  <button
                    type="button"
                    className="action"
                    onClick={() => {
                      client?.applyText(textFrom)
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
                  title="Previous word boundary"
                  aria-label="Step A back one word"
                  disabled={clampedFrom <= 0}
                  onClick={() => setFromIdx(timeline.prevWordStop(clampedFrom))}
                >
                  ‹
                </button>
                <span>
                  <strong>A:</strong> {clampedFrom === 0 ? "Start" : `op ${clampedFrom}`}
                </span>
                <button
                  type="button"
                  className="step-btn"
                  title="Next word boundary"
                  aria-label="Step A forward one word"
                  disabled={clampedFrom >= clampedTo}
                  onClick={() => setFromIdx(Math.min(clampedTo, timeline.nextWordStop(clampedFrom)))}
                >
                  ›
                </button>
              </span>
              <span className="endpoint-group">
                <button
                  type="button"
                  className="step-btn"
                  title="Previous word boundary"
                  aria-label="Step B back one word"
                  disabled={clampedTo <= clampedFrom}
                  onClick={() => setToIdx(Math.max(clampedFrom, timeline.prevWordStop(clampedTo)))}
                >
                  ‹
                </button>
                <span>
                  <strong>B:</strong> {clampedTo === maxOp ? "Current" : `op ${clampedTo}`}
                </span>
                <button
                  type="button"
                  className="step-btn"
                  title="Next word boundary"
                  aria-label="Step B forward one word"
                  disabled={clampedTo >= maxOp}
                  onClick={() => setToIdx(timeline.nextWordStop(clampedTo))}
                >
                  ›
                </button>
              </span>
            </div>
          </div>
        )}

        <footer className="stats">
          <div className="counts">
            {editingTarget ? (
              <label className="stat">
                <strong>{words}</strong> /
                <input
                  className="target-input"
                  type="number"
                  min={1}
                  autoFocus
                  aria-label="Word limit"
                  placeholder="limit"
                  value={targetDraft}
                  onChange={(e) => setTargetDraft(e.target.value)}
                  onBlur={commitWordTarget}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") commitWordTarget()
                    if (e.key === "Escape") setEditingTarget(false)
                  }}
                />
                words
              </label>
            ) : (
              <button
                type="button"
                className={overTarget ? "stat stat-over" : "stat"}
                title="Set or clear a word limit"
                onClick={() => {
                  setTargetDraft(wordTarget ? String(wordTarget) : "")
                  setEditingTarget(true)
                }}
              >
                <strong>{words}{wordTarget !== null ? ` / ${wordTarget}` : ""}</strong>
                {(wordTarget ?? words) === 1 ? "word" : "words"}
                <Icon name="chevron" />
              </button>
            )}
            <span className="divider" aria-hidden="true" />
            <span className="stat">
              <strong>{chars}</strong> {chars === 1 ? "character" : "characters"}
            </span>
          </div>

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
