import { test } from "node:test"
import assert from "node:assert/strict"
import { FugueDoc, applyTextDiff } from "fugue-lemmascript"
import {
  OpTimeline,
  buildHistoryCheckpoints,
  countChars,
  countWords,
  diffWords,
  replayOpsAt,
} from "../src/counter"
import { RoomHub } from "../shared/room_hub"
import { generateRoomId, parseClientMessage, sanitizeRoomId } from "../shared/protocol"
import { RoomClient, anchorAfterLocalOps } from "../src/sync"

test("countWords and countChars match counter.reflective.ink semantics", () => {
  assert.equal(countWords(""), 0)
  assert.equal(countChars(""), 0)
  assert.equal(countWords("   \n\t "), 0)
  assert.equal(countChars("   \n "), 5)

  const sample = "Hello world! This is a quick test sentence.\n\nSecond paragraph here."
  assert.equal(countWords(sample), 11)
  assert.equal(countChars(sample), 67)
})

test("diffWords produces exact, lossless word-by-word diffs preserving whitespace", () => {
  const cases: Array<[string, string]> = [
    ["", ""],
    ["hello world", "hello world"],
    ["", "brand new draft"],
    ["old draft", ""],
    ["The quick brown fox jumps.", "The fast brown fox leaps!"],
    [
      "We propose a formally verified local-first editor.\n\nIt works offline.",
      "We build a verified local-first word counter.\n\nIt works completely offline.",
    ],
  ]

  for (const [before, after] of cases) {
    const parts = diffWords(before, after)
    const reconstructedBefore = parts
      .filter((p) => p.kind !== "add")
      .map((p) => p.text)
      .join("")
    const reconstructedAfter = parts
      .filter((p) => p.kind !== "del")
      .map((p) => p.text)
      .join("")

    assert.equal(reconstructedBefore, before)
    assert.equal(reconstructedAfter, after)
  }

  const d = diffWords("one two three", "one four three")
  assert.ok(d.some((p) => p.kind === "del" && p.text.includes("two")))
  assert.ok(d.some((p) => p.kind === "add" && p.text.includes("four")))
  assert.ok(d.some((p) => p.kind === "equal" && p.text.includes("one")))
  assert.ok(d.some((p) => p.kind === "equal" && p.text.includes("three")))
})

test("buildHistoryCheckpoints and replayOpsAt reconstruct every revision from FugueDoc op log", () => {
  const doc = new FugueDoc(101)
  applyTextDiff(doc, "First draft of our abstract.")
  applyTextDiff(doc, "Concise draft of our abstract.")
  applyTextDiff(doc, "Concise abstract.")

  const ops = doc.getOpLog()
  const cps = buildHistoryCheckpoints(ops)

  assert.equal(cps[0].opCount, 0)
  assert.equal(cps[0].text, "")
  assert.equal(cps[cps.length - 1].opCount, ops.length)
  assert.equal(cps[cps.length - 1].text, "Concise abstract.")
  assert.equal(cps[cps.length - 1].words, 2)
  assert.ok(cps.length >= 4, `expected multiple slider checkpoints, got ${cps.length}`)

  // Every checkpoint text matches direct replay of its op prefix
  for (const cp of cps) {
    assert.equal(replayOpsAt(ops, cp.opCount), cp.text)
    assert.equal(cp.words, countWords(cp.text))
    assert.equal(cp.chars, countChars(cp.text))
  }

  // OpTimeline provides exact continuous random access for EVERY single op 0..ops.length
  const timeline = new OpTimeline(ops, 8)
  assert.equal(timeline.opCount, ops.length)
  for (let k = 0; k <= ops.length; k++) {
    assert.equal(timeline.textAt(k), replayOpsAt(ops, k))
  }
  assert.ok(timeline.nextWordStop(0) > 0 && timeline.nextWordStop(0) < ops.length)
  assert.equal(timeline.prevWordStop(timeline.nextWordStop(0)), 0)
})

test("RoomHub supports async Durable Object hibernation handoff, offline DVV reconnect, and Restore A", () => {
  const alice = new FugueDoc(100_001)
  const bob = new FugueDoc(100_002)

  // 1. Alice writes in a fresh room and pushes ops to the Durable Object
  let hub = new RoomHub()
  const aOps1 = applyTextDiff(alice, "Draft abstract for review.")
  const aRes1 = hub.handleMessage({ type: "ops", replicaId: alice.replicaId, ops: aOps1 }, 1)
  assert.equal(aRes1.dirty, true)
  assert.equal(hub.getDoc().toString(), "Draft abstract for review.")

  // 2. Simulate Durable Object hibernation/eviction: reload from persisted snapshot
  const persisted = hub.save()
  hub = new RoomHub(persisted)

  // 3. Alice closes her laptop; Bob joins later and receives full doc via DVV hello->sync
  const bHello = hub.handleMessage(
    { type: "hello", replicaId: bob.replicaId, state: bob.getSyncState() },
    1,
  )
  assert.equal(bHello.reply?.type, "sync")
  if (bHello.reply?.type === "sync") {
    bob.applyRemoteOps(bHello.reply.ops)
  }
  assert.equal(bob.toString(), "Draft abstract for review.")
  assert.equal(FugueDoc.treesEqual(alice, bob), true)

  // 4. Offline concurrent edits: Alice prepends while Bob appends; Alice anchors cursor at end
  const aliceEndAnchor = alice.createAnchor(alice.length, "right")
  const bobStartAnchor = bob.createAnchor(0, "right")
  applyTextDiff(alice, "Final draft abstract for review.")
  applyTextDiff(bob, "Draft abstract for review. (250w)")

  // 5. Both reconnect to the hub with DVV hello -> sync -> delta handshake
  for (const peer of [alice, bob]) {
    const h = hub.handleMessage(
      { type: "hello", replicaId: peer.replicaId, state: peer.getSyncState() },
      2,
    )
    assert.equal(h.reply?.type, "sync")
    if (h.reply?.type === "sync") {
      peer.applyRemoteOps(h.reply.ops)
      const toServer = peer.exportDelta(h.reply.state)
      if (toServer.length > 0) {
        const pushed = hub.handleMessage(
          { type: "delta", replicaId: peer.replicaId, ops: toServer },
          2,
        )
        assert.equal(pushed.dirty, true)
        if (pushed.broadcast?.type === "ops") {
          const other = peer === alice ? bob : alice
          other.applyRemoteOps(pushed.broadcast.ops)
        }
      }
    }
  }

  // Re-sync Alice with hub delta after Bob's push
  const finalSync = hub.handleMessage(
    { type: "hello", replicaId: alice.replicaId, state: alice.getSyncState() },
    2,
  )
  if (finalSync.reply?.type === "sync") {
    alice.applyRemoteOps(finalSync.reply.ops)
  }

  assert.equal(alice.toString(), bob.toString())
  assert.equal(hub.getDoc().toString(), alice.toString())
  assert.equal(FugueDoc.treesEqual(alice, bob), true)
  assert.equal(FugueDoc.treesEqual(hub.getDoc(), alice), true)

  // Anchors remain valid in bounds after remote edits
  const resolvedAliceEnd = alice.resolveAnchor(aliceEndAnchor)
  const resolvedBobStart = bob.resolveAnchor(bobStartAnchor)
  assert.ok(resolvedAliceEnd >= 0 && resolvedAliceEnd <= alice.length)
  assert.ok(resolvedBobStart >= 0 && resolvedBobStart <= bob.length)

  // 6. Restore an earlier checkpoint cleanly via applyTextDiff
  const cps = buildHistoryCheckpoints(alice.getOpLog())
  const restoreOps = applyTextDiff(alice, cps[0].text)
  const restoreAct = hub.handleMessage(
    { type: "ops", replicaId: alice.replicaId, ops: restoreOps },
    2,
  )
  if (restoreAct.broadcast?.type === "ops") {
    bob.applyRemoteOps(restoreAct.broadcast.ops)
  }
  assert.equal(alice.toString(), "")
  assert.equal(bob.toString(), "")
  assert.equal(FugueDoc.treesEqual(alice, bob), true)
})

test("sanitizeRoomId normalizes arbitrary room slugs cleanly", () => {
  assert.equal(sanitizeRoomId("#My Abstract!!"), "my-abstract")
  assert.equal(sanitizeRoomId("///"), "default")
  assert.equal(sanitizeRoomId("grant_2026-v1"), "grant_2026-v1")
})

test("generateRoomId produces 128-bit unguessable slugs invariant under sanitizeRoomId", () => {
  const seen = new Set<string>()
  for (let i = 0; i < 100; i++) {
    const id = generateRoomId()
    assert.match(id, /^[0-9a-f]{32}$/)
    assert.equal(sanitizeRoomId(id), id)
    seen.add(id)
  }
  assert.equal(seen.size, 100)
})

test("paste performance & 4,000-char stack safety across FugueDoc, reload, and OpTimeline", () => {
  const doc = new FugueDoc(201)
  const payload = "word ".repeat(400) // 2,000 chars
  const t0 = performance.now()
  applyTextDiff(doc, payload)
  const pasteMs = performance.now() - t0
  assert.equal(doc.toString(), payload)
  assert.ok(pasteMs < 1000, `2,000-char paste took too long: ${pasteMs.toFixed(1)}ms`)

  // Sequentially type up to 4,000 chars without stack overflow on render, reload, or Diff timeline
  const longDoc = new FugueDoc(202)
  for (let i = 0; i < 4000; i++) {
    longDoc.insert(i, String.fromCharCode(97 + (i % 26)))
  }
  const rendered = longDoc.toString()
  assert.equal(rendered.length, 4000)

  const reloaded = FugueDoc.load(longDoc.save(), 203)
  assert.equal(reloaded.toString(), rendered)

  const timeline = new OpTimeline(reloaded.getOpLog())
  assert.equal(timeline.textAt(0), "")
  assert.equal(timeline.textAt(2000), rendered.slice(0, 2000))
  assert.equal(timeline.textAt(4000), rendered)
  assert.equal(replayOpsAt(reloaded.getOpLog(), 4000), rendered)
})

test("undo after delete restores exact text and anchorAfterLocalOps keeps caret at edit site", () => {
  // Regression: type a, b, backspace, then undo 3x => "ab", "a", ""
  const doc = new FugueDoc(301)
  applyTextDiff(doc, "a")
  applyTextDiff(doc, "ab")
  applyTextDiff(doc, "a")
  doc.undo()
  assert.equal(doc.toString(), "ab")
  doc.undo()
  assert.equal(doc.toString(), "a")
  doc.undo()
  assert.equal(doc.toString(), "")

  // Regression: local undo/redo keeps caret at edit position instead of jumping to end
  const editor = new FugueDoc(302)
  applyTextDiff(editor, "hello world")
  applyTextDiff(editor, "hello! world")
  const undoOps = editor.undo()
  assert.equal(editor.toString(), "hello world")
  const undoAnchor = anchorAfterLocalOps(editor, undoOps)
  assert.ok(undoAnchor)
  assert.equal(editor.offsetToUtf16(editor.resolveAnchor(undoAnchor)), 5)

  const redoOps = editor.redo()
  assert.equal(editor.toString(), "hello! world")
  const redoAnchor = anchorAfterLocalOps(editor, redoOps)
  assert.ok(redoAnchor)
  assert.equal(editor.offsetToUtf16(editor.resolveAnchor(redoAnchor)), 6)

  // Emoji caret mapping uses UTF-16 offsets (2 code units for one astral emoji)
  const emojiDoc = new FugueDoc(303)
  applyTextDiff(emojiDoc, "abc")
  applyTextDiff(emojiDoc, "😀abc")
  const eUndoOps = emojiDoc.undo()
  assert.equal(emojiDoc.toString(), "abc")
  const eUndoAnchor = anchorAfterLocalOps(emojiDoc, eUndoOps)
  assert.ok(eUndoAnchor)
  assert.equal(emojiDoc.offsetToUtf16(emojiDoc.resolveAnchor(eUndoAnchor)), 0)

  const eRedoOps = emojiDoc.redo()
  assert.equal(emojiDoc.toString(), "😀abc")
  const eRedoAnchor = anchorAfterLocalOps(emojiDoc, eRedoOps)
  assert.ok(eRedoAnchor)
  assert.equal(emojiDoc.offsetToUtf16(emojiDoc.resolveAnchor(eRedoAnchor)), 2)
})

test("diffWords handles sparse edits on 300+ word documents without marking the middle replaced", () => {
  const middle = Array.from({ length: 298 }, (_, i) => `word${i}`).join(" ")
  const before = `alpha ${middle} omega`
  const after = `ALPHA ${middle} OMEGA`

  const parts = diffWords(before, after)
  const reconstructedBefore = parts
    .filter((p) => p.kind !== "add")
    .map((p) => p.text)
    .join("")
  const reconstructedAfter = parts
    .filter((p) => p.kind !== "del")
    .map((p) => p.text)
    .join("")
  assert.equal(reconstructedBefore, before)
  assert.equal(reconstructedAfter, after)

  const equalChars = parts
    .filter((p) => p.kind === "equal")
    .reduce((sum, p) => sum + p.text.length, 0)
  assert.ok(
    equalChars >= middle.length,
    `expected untouched 298-word middle to stay equal (got ${equalChars} equal chars vs ${middle.length})`,
  )
})

test("RoomHub validates client input, rejects malformed ops like object values, and accepts emoji", () => {
  const hub = new RoomHub()

  // Malformed: object value that would previously render as [object Object]
  const badObj = hub.handleMessage(
    {
      type: "ops",
      replicaId: 500,
      ops: [
        {
          tag: "insert",
          id: { replica: 500, counter: 1 },
          parent: { replica: 0, counter: 0 },
          side: "right",
          value: { evil: true },
        },
      ],
    },
    1,
  )
  assert.equal(badObj.dirty, false)
  assert.equal(hub.getDoc().toString(), "")

  // Malformed: multi-char string, empty string, left-of-root, invalid replicaId, invalid sync state
  assert.equal(
    parseClientMessage({
      type: "ops",
      replicaId: 500,
      ops: [
        {
          tag: "insert",
          id: { replica: 500, counter: 1 },
          parent: { replica: 0, counter: 0 },
          side: "right",
          value: "ab",
        },
      ],
    }),
    null,
  )
  assert.equal(
    parseClientMessage({
      type: "ops",
      replicaId: 500,
      ops: [
        {
          tag: "insert",
          id: { replica: 500, counter: 1 },
          parent: { replica: 0, counter: 0 },
          side: "left",
          value: "a",
        },
      ],
    }),
    null,
  )
  assert.equal(
    parseClientMessage({
      type: "hello",
      replicaId: 500,
      state: { vv: { bad: 1 }, deleted: [] },
    }),
    null,
  )

  // Valid 2-UTF-16-unit emoji op passes validation cleanly
  const alice = new FugueDoc(501)
  const emojiOps = applyTextDiff(alice, "hi 😀")
  const res = hub.handleMessage({ type: "ops", replicaId: alice.replicaId, ops: emojiOps }, 1)
  assert.equal(res.dirty, true)
  assert.equal(hub.getDoc().toString(), "hi 😀")
})

test("concurrent emoji replacements leave valid UTF-16 without lone surrogates", () => {
  const alice = new FugueDoc(601)
  const bob = new FugueDoc(602)
  const initOps = applyTextDiff(alice, "😀")
  bob.applyRemoteOps(initOps)

  const aOps = applyTextDiff(alice, "🎉")
  const bOps = applyTextDiff(bob, "🚀")
  alice.applyRemoteOps(bOps)
  bob.applyRemoteOps(aOps)

  assert.equal(alice.toString(), bob.toString())
  const text = alice.toString()
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      assert.ok(next >= 0xdc00 && next <= 0xdfff, "unpaired high surrogate")
      i += 1
    } else {
      assert.ok(code < 0xdc00 || code > 0xdfff, "unpaired low surrogate")
    }
  }
})

test("RoomClient clears cursor anchor on duplicate ops and drops departed BroadcastChannel peers", () => {
  const channels = new Map<string, Set<MockBroadcastChannel>>()
  class MockBroadcastChannel {
    name: string
    onmessage: ((ev: MessageEvent) => void) | null = null
    private closed = false
    constructor(name: string) {
      this.name = name
      let set = channels.get(name)
      if (!set) {
        set = new Set()
        channels.set(name, set)
      }
      set.add(this)
    }
    postMessage(data: unknown) {
      if (this.closed) return
      for (const peer of channels.get(this.name) ?? []) {
        if (peer !== this && !peer.closed && peer.onmessage) {
          peer.onmessage({ data } as MessageEvent)
        }
      }
    }
    close() {
      this.closed = true
      channels.get(this.name)?.delete(this)
    }
  }

  const origBC = globalThis.BroadcastChannel
  const origWS = globalThis.WebSocket
  ;(globalThis as unknown as { BroadcastChannel: unknown }).BroadcastChannel = MockBroadcastChannel
  ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = undefined

  try {
    const anchorEvents: Array<{ kind: "before" | "after"; changed?: boolean }> = []
    let pendingAnchorArmed = false

    const tab1 = new RoomClient("dup-test-room", {
      onBeforeRemoteApply: () => {
        pendingAnchorArmed = true
        anchorEvents.push({ kind: "before" })
      },
      onAfterRemoteApply: (_doc, textChanged) => {
        if (!textChanged) pendingAnchorArmed = false
        anchorEvents.push({ kind: "after", changed: textChanged })
      },
      onChange: () => {},
    })
    const tab2 = new RoomClient("dup-test-room", { onChange: () => {} })

    assert.equal(tab1.peers, 2)
    assert.equal(tab2.peers, 2)

    // Tab 2 types "hello " -> delivered over BroadcastChannel to Tab 1
    const ops = tab2.applyText("hello ")
    assert.equal(tab1.doc.toString(), "hello ")
    assert.equal(anchorEvents[anchorEvents.length - 1]?.changed, true)
    // Simulate React useLayoutEffect consuming the anchor after text change
    pendingAnchorArmed = false

    // Simulate the same ops arriving a second time (e.g., over WebSocket)
    ;(tab1 as unknown as { applyRemoteWithHooks: (o: typeof ops) => void }).applyRemoteWithHooks(ops)
    assert.equal(anchorEvents[anchorEvents.length - 1]?.changed, false)
    assert.equal(pendingAnchorArmed, false, "duplicate ops must clear pending anchor immediately")

    // Simulate Tab 2 reloading 3 times: peer count must stay 2, then drop to 1 on close
    tab2.destroy()
    assert.equal(tab1.peers, 1)

    for (let i = 0; i < 3; i++) {
      const reloaded = new RoomClient("dup-test-room", { onChange: () => {} })
      assert.equal(tab1.peers, 2)
      reloaded.destroy()
      assert.equal(tab1.peers, 1)
    }

    tab1.destroy()
  } finally {
    ;(globalThis as unknown as { BroadcastChannel: unknown }).BroadcastChannel = origBC
    ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = origWS
  }
})

test("RoomClient undoes and redoes a replaced selection in ONE atomic press", () => {
  const origBC = globalThis.BroadcastChannel
  const origWS = globalThis.WebSocket
  ;(globalThis as unknown as { BroadcastChannel: unknown }).BroadcastChannel = undefined
  ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = undefined

  try {
    const client = new RoomClient("undo-replace-room", { onChange: () => {} })
    client.applyText("hello world")
    // Replace "world" with "there" in a single textarea change (delete + insert)
    client.applyText("hello there")
    assert.equal(client.doc.toString(), "hello there")

    // ONE Cmd+Z must revert straight back to "hello world" (no empty intermediate state!)
    client.undo()
    assert.equal(client.doc.toString(), "hello world")

    // ONE Cmd+Shift+Z must reapply straight to "hello there"
    client.redo()
    assert.equal(client.doc.toString(), "hello there")

    // Undo twice reaches empty cleanly
    client.undo()
    assert.equal(client.doc.toString(), "hello world")
    client.undo()
    assert.equal(client.doc.toString(), "")
    client.destroy()
  } finally {
    ;(globalThis as unknown as { BroadcastChannel: unknown }).BroadcastChannel = origBC
    ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = origWS
  }
})

test("RoomHub incremental persistedOps rows reconstruct identical FugueDoc via fromOps", () => {
  const hub = new RoomHub()
  const persistedRows: string[] = []
  const alice = new FugueDoc(701)
  const bob = new FugueDoc(702)

  const ops1 = applyTextDiff(alice, "First sentence. ")
  const act1 = hub.handleMessage({ type: "ops", replicaId: alice.replicaId, ops: ops1 }, 2)
  assert.equal(act1.dirty, true)
  assert.ok(act1.persistedOps && act1.persistedOps.length === ops1.length)
  for (const op of act1.persistedOps) persistedRows.push(JSON.stringify(op))
  bob.applyRemoteOps(ops1)

  const ops2 = applyTextDiff(bob, "First sentence. Second sentence! 🚀")
  const act2 = hub.handleMessage({ type: "ops", replicaId: bob.replicaId, ops: ops2 }, 2)
  assert.equal(act2.dirty, true)
  assert.ok(act2.persistedOps && act2.persistedOps.length === ops2.length)
  for (const op of act2.persistedOps) persistedRows.push(JSON.stringify(op))

  // Simulate DO restart reading individual SQLite rows
  const replayed = persistedRows.map((raw) => JSON.parse(raw))
  const reloadedHub = RoomHub.fromOps(replayed)
  assert.equal(reloadedHub.getDoc().toString(), "First sentence. Second sentence! 🚀")
  assert.equal(FugueDoc.treesEqual(hub.getDoc(), reloadedHub.getDoc()), true)
})

test("two peers typing concurrently at both ends lose zero characters when remote apply flushes DOM synchronously", () => {
  const channels = new Map<string, Set<MockBC>>()
  class MockBC {
    name: string
    onmessage: ((ev: MessageEvent) => void) | null = null
    private closed = false
    constructor(name: string) {
      this.name = name
      let set = channels.get(name)
      if (!set) {
        set = new Set()
        channels.set(name, set)
      }
      set.add(this)
    }
    postMessage(data: unknown) {
      if (this.closed) return
      for (const peer of channels.get(this.name) ?? []) {
        if (peer !== this && !peer.closed && peer.onmessage) {
          peer.onmessage({ data } as MessageEvent)
        }
      }
    }
    close() {
      this.closed = true
      channels.get(this.name)?.delete(this)
    }
  }

  const origBC = globalThis.BroadcastChannel
  const origWS = globalThis.WebSocket
  ;(globalThis as unknown as { BroadcastChannel: unknown }).BroadcastChannel = MockBC
  ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = undefined

  try {
    // Track each simulated textarea's DOM value + caret (updated synchronously in onAfterRemoteApply, matching flushSync!)
    let domA = ""
    let caretA = 0
    let pendingAnchorA: ReturnType<FugueDoc["createAnchor"]> | null = null

    let domB = ""
    let caretB = 0
    let pendingAnchorB: ReturnType<FugueDoc["createAnchor"]> | null = null

    const clientA = new RoomClient("concurrent-typing-room", {
      onBeforeRemoteApply: (doc) => {
        pendingAnchorA = doc.createAnchor(doc.utf16ToOffset(caretA), "right")
      },
      onAfterRemoteApply: (doc, textChanged) => {
        if (textChanged) {
          domA = doc.toString()
          if (pendingAnchorA) {
            caretA = doc.offsetToUtf16(doc.resolveAnchor(pendingAnchorA))
          }
        }
        pendingAnchorA = null
      },
      onChange: () => {},
    })

    const clientB = new RoomClient("concurrent-typing-room", {
      onBeforeRemoteApply: (doc) => {
        pendingAnchorB = doc.createAnchor(doc.utf16ToOffset(caretB), "right")
      },
      onAfterRemoteApply: (doc, textChanged) => {
        if (textChanged) {
          domB = doc.toString()
          if (pendingAnchorB) {
            caretB = doc.offsetToUtf16(doc.resolveAnchor(pendingAnchorB))
          }
        }
        pendingAnchorB = null
      },
      onChange: () => {},
    })

    // Seed initial 500-char document
    const seed = "base ".repeat(100)
    clientA.applyText(seed)
    domA = clientA.doc.toString()
    caretA = 0 // Alice types at the start
    caretB = domB.length // Bob types at the end

    // Interleave 100 keystrokes from Alice at start and 100 keystrokes from Bob at end
    for (let i = 0; i < 100; i++) {
      const chA = "A"
      domA = domA.slice(0, caretA) + chA + domA.slice(caretA)
      caretA += 1
      clientA.applyText(domA)

      const chB = "B"
      domB = domB.slice(0, caretB) + chB + domB.slice(caretB)
      caretB += 1
      clientB.applyText(domB)
    }

    assert.equal(clientA.doc.toString(), clientB.doc.toString())
    assert.equal(domA, clientA.doc.toString())
    assert.equal(domB, clientB.doc.toString())
    assert.equal(clientA.doc.toString().length, seed.length + 200)
    assert.equal(clientA.doc.toString().startsWith("A".repeat(100)), true)
    assert.equal(clientA.doc.toString().endsWith("B".repeat(100)), true)

    clientA.destroy()
    clientB.destroy()
  } finally {
    ;(globalThis as unknown as { BroadcastChannel: unknown }).BroadcastChannel = origBC
    ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = origWS
  }
})

test("RoomClient surfaces localStorage quota errors cleanly instead of failing silently", () => {
  const origBC = globalThis.BroadcastChannel
  const origWS = globalThis.WebSocket
  const origLS = globalThis.localStorage
  ;(globalThis as unknown as { BroadcastChannel: unknown }).BroadcastChannel = undefined
  ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = undefined
  ;(globalThis as unknown as { localStorage: unknown }).localStorage = {
    getItem: () => null,
    setItem: () => {
      throw new Error("QuotaExceededError")
    },
    removeItem: () => {},
  }

  try {
    const client = new RoomClient("quota-room", { onChange: () => {} })
    client.applyText("hello")
    assert.ok(client.storageWarning && client.storageWarning.includes("storage"))
    client.clearNotice()
    assert.equal(client.storageWarning, null)
    client.destroy()
  } finally {
    ;(globalThis as unknown as { BroadcastChannel: unknown }).BroadcastChannel = origBC
    ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = origWS
    ;(globalThis as unknown as { localStorage: unknown }).localStorage = origLS
  }
})
