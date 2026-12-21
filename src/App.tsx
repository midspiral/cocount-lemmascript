import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import type { CursorAnchor, FugueDoc } from "fugue-lemmascript"
import { generateRoomId, sanitizeRoomId } from "../shared/protocol"
import {
  buildHistoryCheckpoints,
  countChars,
  countWords,
  diffWords,
} from "./counter"
import { RoomClient } from "./sync"

type Theme = "light" | "dark"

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
  const draggingRef = useRef<"a" | "b" | null>(null)
  const [activeThumb, setActiveThumb] = useState<"a" | "b" | null>(null)

  function indexFromClientX(clientX: number): number {
    const el = trackRef.current
    if (!el || max <= 0) return 0
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0) return 0
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
    return Math.round(ratio * max)
  }

  function applyDrag(which: "a" | "b", clientX: number) {
    const idx = indexFromClientX(clientX)
    if (which === "a") {
      onChangeFrom(Math.min(idx, to))
    } else {
      onChangeTo(Math.max(idx, from))
    }
  }

  function startDrag(which: "a" | "b", e: React.PointerEvent) {
    e.preventDefault()
    e.stopPropagation()
    draggingRef.current = which
    setActiveThumb(which)
    trackRef.current?.setPointerCapture(e.pointerId)
    applyDrag(which, e.clientX)
  }

  function handleTrackPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (max <= 0) return
    const idx = indexFromClientX(e.clientX)
    const distA = Math.abs(idx - from)
    const distB = Math.abs(idx - to)
    // If both thumbs are stacked on the same spot, drag A left or B right
    const which: "a" | "b" =
      distA < distB ? "a" : distB < distA ? "b" : idx <= from ? "a" : "b"
    startDrag(which, e)
  }

  function handlePointerMove(e: React.PointerEvent<HTMLDivElement>) {
    if (!draggingRef.current) return
    applyDrag(draggingRef.current, e.clientX)
  }

  function handlePointerUp(e: React.PointerEvent<HTMLDivElement>) {
    if (!draggingRef.current) return
    draggingRef.current = null
    setActiveThumb(null)
    if (trackRef.current?.hasPointerCapture(e.pointerId)) {
      trackRef.current.releasePointerCapture(e.pointerId)
    }
  }

  const fromPct = max > 0 ? (from / max) * 100 : 0
  const toPct = max > 0 ? (to / max) * 100 : 100

  return (
    <div
      ref={trackRef}
      className="dual-range"
      onPointerDown={handleTrackPointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
    >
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
        className={activeThumb === "a" ? "dual-thumb active" : "dual-thumb"}
        style={{ left: `${fromPct}%`, zIndex: activeThumb === "a" ? 6 : from === to && from > 0 ? 5 : 3 }}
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
        className={activeThumb === "b" ? "dual-thumb active" : "dual-thumb"}
        style={{ left: `${toPct}%`, zIndex: activeThumb === "b" ? 5 : 4 }}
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
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const pendingSelectionRef = useRef<{ start: CursorAnchor; end: CursorAnchor } | null>(null)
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

  // Keep roomId in sync when the user navigates via URL hash
  useEffect(() => {
    const onHash = () => {
      const hash = window.location.hash.replace(/^#/, "").trim()
      if (hash) {
        const clean = sanitizeRoomId(hash)
        setRoomId((prev) => (prev === clean ? prev : clean))
      }
    }
    window.addEventListener("hashchange", onHash)
    return () => window.removeEventListener("hashchange", onHash)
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
        pendingSelectionRef.current = {
          start: doc.createAnchor(el.selectionStart, "right"),
          end: doc.createAnchor(el.selectionEnd, "right"),
        }
      },
      onAfterRemoteApply: () => {
        // Restored synchronously inside useLayoutEffect once React updates the textarea value
      },
      onChange: () => {
        setVersion((v) => v + 1)
      },
    })
    clientRef.current = client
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
  const words = countWords(text)
  const chars = countChars(text)
  const opLog = client ? client.doc.getOpLog() : []
  const opCount = opLog.length

  // Restore anchored cursor/selection cleanly after remote CRDT edits render
  useLayoutEffect(() => {
    const pending = pendingSelectionRef.current
    const el = textareaRef.current
    const activeClient = clientRef.current
    if (!pending || !el || !activeClient || document.activeElement !== el) return
    pendingSelectionRef.current = null
    const start = activeClient.doc.resolveAnchor(pending.start)
    const end = activeClient.doc.resolveAnchor(pending.end)
    el.setSelectionRange(start, Math.max(start, end))
  }, [text])

  // Build history checkpoints lazily only when History mode is open
  const checkpoints = useMemo(() => {
    if (!historyOpen) return []
    return buildHistoryCheckpoints(opLog)
  }, [historyOpen, opCount, roomId])

  const maxIdx = Math.max(0, checkpoints.length - 1)
  const clampedFrom = Math.max(0, Math.min(fromIdx, maxIdx))
  const clampedTo = Math.max(clampedFrom, Math.min(toIdx, maxIdx))

  const cpFrom = checkpoints[clampedFrom]
  const cpTo = checkpoints[clampedTo]

  const diffParts = useMemo(() => {
    if (!historyOpen || !cpFrom || !cpTo) return []
    return diffWords(cpFrom.text, cpTo.text)
  }, [historyOpen, cpFrom, cpTo])

  function openHistory() {
    if (!client) return
    const cps = buildHistoryCheckpoints(client.doc.getOpLog())
    const last = Math.max(0, cps.length - 1)
    setFromIdx(0)
    setToIdx(last)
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
      client.undo()
    } else if ((key === "z" && e.shiftKey) || key === "y") {
      e.preventDefault()
      client.redo()
    }
  }

  const wordDelta = cpFrom && cpTo ? formatDelta(cpTo.words - cpFrom.words) : null
  const charDelta = cpFrom && cpTo ? formatDelta(cpTo.chars - cpFrom.chars) : null
  const overTarget = wordTarget !== null && words > wordTarget

  return (
    <div className="app-container">
      <div className="editor-shell">
        {historyOpen ? (
          <div className="diff-view" aria-label="Word-by-word diff between selected revisions">
            {diffParts.length === 0 ? (
              <span className="diff-empty">(empty)</span>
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
            ref={textareaRef}
            className="textarea"
            rows={8}
            value={text}
            aria-label="Collaborative text area"
            onKeyDown={handleKeyDown}
            onChange={(e) => {
              clientRef.current?.applyText(e.target.value)
            }}
          />
        )}
      </div>

      {historyOpen && cpFrom && cpTo && wordDelta && charDelta && (
        <div className="history-bar">
          <div className="history-meta">
            <div className="history-deltas">
              <span>
                <strong>Words:</strong> {cpFrom.words} → {cpTo.words}{" "}
                <span className={wordDelta.cls}>({wordDelta.text})</span>
              </span>
              <span>
                <strong>Characters:</strong> {cpFrom.chars} → {cpTo.chars}{" "}
                <span className={charDelta.cls}>({charDelta.text})</span>
              </span>
            </div>
            <div className="history-actions">
              {cpFrom.text !== text && (
                <button
                  type="button"
                  className="pill-action"
                  onClick={() => {
                    client?.applyText(cpFrom.text)
                    setHistoryOpen(false)
                  }}
                >
                  Restore A
                </button>
              )}
              <button
                type="button"
                className="pill-action active"
                onClick={() => setHistoryOpen(false)}
              >
                Done
              </button>
            </div>
          </div>

          <DualRangeSlider
            max={maxIdx}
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
                aria-label="Step A back"
                disabled={clampedFrom <= 0}
                onClick={() => setFromIdx(Math.max(0, clampedFrom - 1))}
              >
                ‹
              </button>
              <span>
                <strong>A:</strong> {cpFrom.label} (op {cpFrom.opCount})
              </span>
              <button
                type="button"
                className="step-btn"
                aria-label="Step A forward"
                disabled={clampedFrom >= clampedTo}
                onClick={() => setFromIdx(Math.min(clampedTo, clampedFrom + 1))}
              >
                ›
              </button>
            </span>
            <span className="endpoint-group">
              <button
                type="button"
                className="step-btn"
                aria-label="Step B back"
                disabled={clampedTo <= clampedFrom}
                onClick={() => setToIdx(Math.max(clampedFrom, clampedTo - 1))}
              >
                ‹
              </button>
              <span>
                <strong>B:</strong> {cpTo.label} (op {cpTo.opCount})
              </span>
              <button
                type="button"
                className="step-btn"
                aria-label="Step B forward"
                disabled={clampedTo >= maxIdx}
                onClick={() => setToIdx(Math.min(maxIdx, clampedTo + 1))}
              >
                ›
              </button>
            </span>
          </div>
        </div>
      )}

      <div className="stats">
        {editingTarget ? (
          <span>
            <strong>Words:</strong> {words} /{" "}
            <input
              className="target-input"
              type="number"
              min={1}
              autoFocus
              placeholder="limit"
              value={targetDraft}
              onChange={(e) => setTargetDraft(e.target.value)}
              onBlur={commitWordTarget}
              onKeyDown={(e) => {
                if (e.key === "Enter") commitWordTarget()
                if (e.key === "Escape") setEditingTarget(false)
              }}
            />
          </span>
        ) : (
          <button
            type="button"
            className={overTarget ? "stat-btn stat-over" : "stat-btn"}
            title="Click to set or clear an optional word limit"
            onClick={() => {
              setTargetDraft(wordTarget ? String(wordTarget) : "")
              setEditingTarget(true)
            }}
          >
            <strong>Words:</strong> {words}
            {wordTarget !== null ? ` / ${wordTarget}` : ""}
          </button>
        )}

        <span>
          <strong>Characters:</strong> {chars}
        </span>

        <span className="pill-divider" aria-hidden="true" />

        <span className="peer-status" title={`Room #${roomId} (${client?.status ?? "connecting"})`}>
          <span className={`dot ${client?.status ?? "connecting"}`} />
          {client?.status === "offline"
            ? "offline"
            : `${client?.peers ?? 1} ${(client?.peers ?? 1) === 1 ? "peer" : "peers"}`}
        </span>

        <button type="button" className="pill-action" onClick={handleCopyLink}>
          {copied ? "Copied" : "Copy link"}
        </button>

        <button
          type="button"
          className={historyOpen ? "pill-action active" : "pill-action"}
          disabled={opCount === 0}
          onClick={() => (historyOpen ? setHistoryOpen(false) : openHistory())}
        >
          Diff
        </button>

        <button
          type="button"
          className="pill-action"
          title="Start a fresh room"
          onClick={handleNewRoom}
        >
          New
        </button>

        <button
          type="button"
          className="pill-action"
          title="Toggle light/dark theme"
          onClick={() => setTheme((t) => (t === "light" ? "dark" : "light"))}
        >
          {theme === "light" ? "Dark" : "Light"}
        </button>
      </div>
    </div>
  )
}
