import { test } from "node:test"
import assert from "node:assert/strict"
import {
  FugueDoc,
  SyncClient,
  SyncRoom,
  applyTextDiff,
  encodePackedLog,
  parseClientMessage,
  parsePackedLog,
  wirePackedLogLogicalLen,
  type PackedOp,
  type WirePackedOp,
} from "fugue-lemmascript"
import { cursorPosition, indentLines, insertNewline, lineStarts } from "../src/editor"
import { OpTimeline, diffLines, replayOpsAt } from "../src/history"
import {
  COCODE_ROOM_OPTIONS,
  generateRoomId,
  parseCocodeServerMessage,
  sanitizeRoomId,
} from "../shared/protocol"
import { RoomClient, storageKey } from "../src/sync"
import {
  COCODE_BATCHES_TABLE,
  appendCocodeBatchRows,
  loadCocodeRoom,
  type CocodeRoomStorage,
} from "../worker/storage"

test("cursor positions handle tabs, Unicode, blank lines and trailing newlines", () => {
  const text = "\t🙂a\n\nb\tc\n"
  const starts = lineStarts(text)
  assert.deepEqual(lineStarts(""), [0])
  assert.deepEqual(starts, [0, 5, 6, 10])
  assert.deepEqual(cursorPosition(text, starts, 0), { line: 1, column: 1 })
  assert.deepEqual(cursorPosition(text, starts, 3), { line: 1, column: 4 })
  assert.deepEqual(cursorPosition(text, starts, 5), { line: 2, column: 1 })
  assert.deepEqual(cursorPosition(text, starts, 8), { line: 3, column: 3 })
  assert.deepEqual(cursorPosition(text, starts, 10), { line: 4, column: 1 })
})

test("Enter copies indentation up to the caret and indents after an opening delimiter", () => {
  assert.deepEqual(insertNewline("    foo", 2, 4), {
    changes: [{ from: 2, to: 4, insert: "\n  " }], start: 5, end: 5,
  })
  for (const delimiter of ["{", "[", "("]) {
    assert.equal(insertNewline("x\n\t" + delimiter, 4, 4).changes[0].insert, "\n\t  ")
  }
  assert.equal(insertNewline("\ncode", 0, 0).changes[0].insert, "\n")
})

test("indentation edits only line prefixes and maps both ends of the selection", () => {
  assert.deepEqual(indentLines("ab", 1, 1, false), {
    changes: [{ from: 1, to: 1, insert: "  " }], start: 3, end: 3,
  })
  assert.deepEqual(indentLines("a\nb\nc", 0, 4, false), {
    changes: [{ from: 0, to: 0, insert: "  " }, { from: 2, to: 2, insert: "  " }],
    start: 2, end: 8,
  })
  assert.deepEqual(indentLines("  a\n\tb\n c", 1, 8, true), {
    changes: [
      { from: 0, to: 2, insert: "" }, { from: 4, to: 5, insert: "" }, { from: 7, to: 8, insert: "" },
    ],
    start: 0, end: 4,
  })
  assert.deepEqual(indentLines("a", 0, 0, true), { changes: [], start: 0, end: 0 })
  assert.deepEqual(indentLines("  a", 1, 1, true), {
    changes: [{ from: 0, to: 2, insert: "" }], start: 0, end: 0,
  })
})

test("diffLines compares complete lines, preserving indentation, blank lines and EOF", () => {
  const cases: Array<[string, string]> = [
    ["", ""],
    ["\n\n", "\n"],
    ["x\n", "x"],
    ["", "foo()\n"],
    ["\tfoo()", ""],
    ["a\n\nb", "a\n\tb\n"],
    ["a\nb\nc\n", "c\nb\na\n"],
    ["😀\nfoo\n", "😀\n  foo\n"],
  ]
  for (const [before, after] of cases) {
    const parts = diffLines(before, after)
    assert.equal(parts.filter(p => p.kind !== "add").map(p => p.text).join(""), before)
    assert.equal(parts.filter(p => p.kind !== "del").map(p => p.text).join(""), after)
  }
  assert.deepEqual(diffLines("one\n  two\nthree", "one\n  four\nthree"), [
    { kind: "equal", text: "one\n" },
    { kind: "del", text: "  two\n" },
    { kind: "add", text: "  four\n" },
    { kind: "equal", text: "three" },
  ])
})

test("OpTimeline replays every operation and steps between line and edit boundaries", () => {
  const doc = new FugueDoc(101)
  doc.insert(0, "a b\n\nc")
  doc.delete(4)
  doc.insert(4, "  ")
  const ops = doc.getOpLog()
  const timeline = new OpTimeline(ops)
  assert.equal(timeline.opCount, ops.length)
  assert.deepEqual(timeline.stops, [0, 4, 5, 6, 7, 9])
  assert.equal(timeline.nextStop(0), 4)
  assert.equal(timeline.prevStop(4), 0)
  assert.equal(timeline.prevStop(9), 7)
  const replica = new FugueDoc(102)
  for (let k = 0; k <= ops.length; k++) {
    if (k) replica.applyRemoteOps([ops[k - 1]])
    assert.equal(timeline.textAt(k), replica.toString())
    assert.equal(replayOpsAt(ops, k), replica.toString())
  }
})

test("SyncRoom supports DO hibernation/restart via batch rows, offline DVV reconnect, save-failure 1011 recovery, and Restore A", async () => {
  const persistedBatchRows: string[] = []
  let failNextSave = false

  const makeRoom = () =>
    SyncRoom.fromPackedBatches(
      persistedBatchRows.map((raw) => {
        const parsed = parsePackedLog(JSON.parse(raw))
        assert.ok(parsed)
        return parsed as PackedOp[]
      }),
      { roomId: "abstract-room", ...COCODE_ROOM_OPTIONS },
    )

  const alice = new SyncClient({ roomId: "abstract-room" })
  const bob = new SyncClient({ roomId: "abstract-room" })

  // 1. Alice writes in a fresh room and persists as a single compressed batch row (1 write per message!)
  let room = makeRoom()
  room.connect("a1")
  const ha1 = room.handleHello("a1", alice.createHelloMessage())
  assert.equal(ha1.ok, true)
  if (ha1.ok) alice.onWelcome(ha1.welcome)

  const aEdit1 = alice.applyLocalText("Draft abstract for review.")
  const aRes1 = await room.handleOpsAsync("a1", aEdit1.opsToSend, async (batch) => {
    persistedBatchRows.push(JSON.stringify(encodePackedLog(batch)))
  })
  assert.equal(aRes1.ok, true)
  if (aRes1.ok) alice.onAck(aRes1.ack)
  assert.equal(persistedBatchRows.length, 1, "entire message must persist as ONE batch row")
  assert.equal(room.getText(), "Draft abstract for review.")

  // 2. Simulate Durable Object hibernation/eviction: reload strictly from persisted batch rows
  room = makeRoom()
  room.connect("b1")
  const hb1 = room.handleHello("b1", bob.createHelloMessage())
  assert.equal(hb1.ok, true)
  if (hb1.ok) {
    assert.notEqual(parseCocodeServerMessage(hb1.welcome), null)
    bob.onWelcome(hb1.welcome)
  }
  assert.equal(bob.getText(), "Draft abstract for review.")
  assert.equal(FugueDoc.treesEqual(alice.getDoc(), bob.getDoc()), true)

  // 3. Simulated storage write failure -> handleOpsAsync returns shouldCloseSocket: true
  //    without mutating room state; reconnecting resends both the failed edit AND later edits!
  room.connect("a2")
  const ha2 = room.handleHello("a2", alice.createHelloMessage())
  if (ha2.ok) alice.onWelcome(ha2.welcome)

  failNextSave = true
  const failedEdit = alice.applyLocalText("Draft abstract for review. (v1)")
  const failedRes = await room.handleOpsAsync("a2", failedEdit.opsToSend, async (batch) => {
    if (failNextSave) {
      failNextSave = false
      throw new Error("SQLITE_FULL")
    }
    persistedBatchRows.push(JSON.stringify(encodePackedLog(batch)))
  })
  assert.equal(failedRes.ok, false)
  if (!failedRes.ok) assert.equal(failedRes.shouldCloseSocket, true)
  assert.equal(room.getText(), "Draft abstract for review.")

  // Worker closes 1011 -> Alice disconnects, types more offline, reconnects, and syncs ALL edits
  room.disconnect("a2")
  alice.onDisconnect()
  alice.applyLocalText("Draft abstract for review. (v1) + more")

  room.connect("a3")
  const ha3 = room.handleHello("a3", alice.createHelloMessage())
  assert.equal(ha3.ok, true)
  if (ha3.ok) {
    const wa3 = alice.onWelcome(ha3.welcome)
    for (const chunk of wa3.chunks) {
      const ok = await room.handleOpsAsync("a3", chunk, async (batch) => {
        persistedBatchRows.push(JSON.stringify(encodePackedLog(batch)))
      })
      assert.equal(ok.ok, true)
      if (ok.ok) {
        alice.onAck(ok.ack)
        if (ok.broadcast) bob.onRemoteOps(ok.broadcast.ops)
      }
    }
  }
  assert.equal(room.getText(), "Draft abstract for review. (v1) + more")
  assert.equal(bob.getText(), "Draft abstract for review. (v1) + more")
  assert.equal(FugueDoc.treesEqual(alice.getDoc(), bob.getDoc()), true)

  // 4. Restore an earlier checkpoint cleanly via applyLocalText
  const timeline = new OpTimeline(alice.getDoc().getOpLog())
  const restore = alice.applyLocalText(timeline.textAt(0))
  const rRestore = await room.handleOpsAsync("a3", restore.opsToSend, async (batch) => {
    persistedBatchRows.push(JSON.stringify(encodePackedLog(batch)))
  })
  assert.equal(rRestore.ok, true)
  if (rRestore.ok) {
    alice.onAck(rRestore.ack)
    if (rRestore.broadcast) bob.onRemoteOps(rRestore.broadcast.ops)
  }
  assert.equal(alice.getText(), "")
  assert.equal(bob.getText(), "")
  assert.equal(FugueDoc.treesEqual(alice.getDoc(), bob.getDoc()), true)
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

test("undo after delete restores exact text and SyncClient.undo/redo returns exact caretAnchor", () => {
  const client = new SyncClient({ roomId: "undo-caret-room" })
  client.applyLocalText("a")
  client.applyLocalText("ab")
  client.applyLocalText("a")
  client.undo()
  assert.equal(client.getText(), "ab")
  client.undo()
  assert.equal(client.getText(), "a")
  client.undo()
  assert.equal(client.getText(), "")

  const editor = new SyncClient({ roomId: "undo-caret-2" })
  editor.applyLocalText("hello world")
  editor.applyLocalText("hello! world")
  const undoRes = editor.undo()
  assert.equal(editor.getText(), "hello world")
  assert.ok(undoRes.caretAnchor)
  assert.equal(editor.getDoc().offsetToUtf16(editor.resolveAnchor(undoRes.caretAnchor)), 5)

  const redoRes = editor.redo()
  assert.equal(editor.getText(), "hello! world")
  assert.ok(redoRes.caretAnchor)
  assert.equal(editor.getDoc().offsetToUtf16(editor.resolveAnchor(redoRes.caretAnchor)), 6)

  const emoji = new SyncClient({ roomId: "undo-caret-emoji" })
  emoji.applyLocalText("abc")
  emoji.applyLocalText("😀abc")
  const eUndo = emoji.undo()
  assert.equal(emoji.getText(), "abc")
  assert.ok(eUndo.caretAnchor)
  assert.equal(emoji.getDoc().offsetToUtf16(emoji.resolveAnchor(eUndo.caretAnchor)), 0)

  const eRedo = emoji.redo()
  assert.equal(emoji.getText(), "😀abc")
  assert.ok(eRedo.caretAnchor)
  assert.equal(emoji.getDoc().offsetToUtf16(emoji.resolveAnchor(eRedo.caretAnchor)), 2)
})

test("diffLines handles sparse edits on 300-line files without marking the middle replaced", () => {
  const middle = Array.from({ length: 298 }, (_, i) => `line${i}`).join("\n")
  const before = `alpha\n${middle}\nomega`
  const after = `ALPHA\n${middle}\nOMEGA`

  const parts = diffLines(before, after)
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
    `expected untouched 298-line middle to stay equal (got ${equalChars} equal chars vs ${middle.length})`,
  )
})

test("SyncRoom & parseClientMessage reject malformed ops like object values and accept emoji", () => {
  const room = new SyncRoom({ roomId: "validate-room", ...COCODE_ROOM_OPTIONS })
  room.connect("s1")

  assert.equal(
    parseClientMessage({
      type: "ops",
      ops: [
        {
          tag: "insert",
          id: { replica: 500, counter: 1 },
          parent: { replica: 0, counter: 0 },
          side: "right",
          value: { evil: true },
        },
      ],
    }),
    null,
  )
  assert.equal(
    parseClientMessage({
      type: "ops",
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
      syncState: { vv: { bad: 1 }, deleted: [] },
    }),
    null,
  )

  const alice = new SyncClient({ roomId: "validate-room" })
  alice.applyLocalText("hi 😀")
  const emojiWire = encodePackedLog(alice.getDoc().getPackedOpLog())
  const res = room.handleOps("s1", emojiWire)
  assert.equal(res.ok, true)
  assert.equal(room.getText(), "hi 😀")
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

test("RoomClient clears cursor anchor on duplicate ops, drops departed BroadcastChannel peers, and defers remote ops during IME composition", () => {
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
    pendingAnchorArmed = false

    // Duplicate ops clear pending anchor immediately
    ;(tab1 as unknown as { applyBroadcastOps: (o: typeof ops) => void }).applyBroadcastOps(ops)
    assert.equal(anchorEvents[anchorEvents.length - 1]?.changed, false)
    assert.equal(pendingAnchorArmed, false, "duplicate ops must clear pending anchor immediately")

    // IME composition holds remote ops until setComposing(false)
    tab1.setComposing(true)
    tab2.applyText("hello REMOTE")
    assert.equal(tab1.doc.toString(), "hello ", "remote edit must be deferred while composing")
    tab1.applyText("hello 你好")
    tab1.setComposing(false)
    assert.ok(tab1.doc.toString().includes("你好"))
    assert.ok(tab1.doc.toString().includes("REMOTE"))
    assert.equal(tab1.doc.toString(), tab2.doc.toString())

    // Peer count drops cleanly on tab close / reload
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

test("RoomClient groups block edits even if another peer deletes one of the indents", () => {
  const origWS = globalThis.WebSocket
  ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = undefined
  const roomId = "indent-undo"
  let notifications = 0
  const client = new RoomClient(roomId, { onChange: () => notifications++ })
  try {
    const peer = new FugueDoc(401)
    const seed = "one😀\ntwo\nthree"
    peer.applyRemoteOps(client.applyText(seed))
    notifications = 0
    const command = indentLines(seed, 0, seed.length, false)
    const ops = client.applyChanges(command.changes)
    assert.equal(notifications, 1)
    assert.equal(ops.length, 6)
    assert.ok(ops.every(op => op.tag === "insert" && op.value === " "))
    peer.applyRemoteOps(ops)
    assert.equal(peer.toString(), "  one😀\n  two\n  three")

    // Delete the second indent from the peer, leaving no inverse for that undo step.
    client.sync.applyLocalPeerOps(roomId, peer.delete(7, 2))
    peer.applyRemoteOps(client.undo().ops)
    assert.equal(peer.toString(), seed)
    client.undo()
    assert.equal(client.doc.toString(), "")
    client.redo()
    assert.equal(client.doc.toString(), seed)
    client.redo()
    assert.equal(client.doc.toString(), "  one😀\ntwo\n  three")
    client.undo()
    assert.equal(client.doc.toString(), seed)
  } finally {
    client.destroy()
    ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = origWS
  }
})

test("RoomClient undoes and redoes a replaced selection in one press", () => {
  const origBC = globalThis.BroadcastChannel
  const origWS = globalThis.WebSocket
  ;(globalThis as unknown as { BroadcastChannel: unknown }).BroadcastChannel = undefined
  ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = undefined

  try {
    const client = new RoomClient("undo-replace-room", { onChange: () => {} })
    client.applyText("hello world")
    client.applyText("hello there")
    assert.equal(client.doc.toString(), "hello there")

    client.undo()
    assert.equal(client.doc.toString(), "hello world")

    client.redo()
    assert.equal(client.doc.toString(), "hello there")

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

test("RoomClient reloads v3 compressed SyncClient localStorage snapshot & keeps dismissed storage warning dismissed", () => {
  const origBC = globalThis.BroadcastChannel
  const origWS = globalThis.WebSocket
  const origLS = globalThis.localStorage
  ;(globalThis as unknown as { BroadcastChannel: unknown }).BroadcastChannel = undefined
  ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = undefined

  // 1. Compressed v3 SyncClient.save() snapshot reload under fresh `cocode:v3:room:*` namespace
  const store = new Map<string, string>()
  const seed = new SyncClient({ roomId: "v3-room" })
  seed.applyLocalText("v3 offline draft")
  store.set(storageKey("v3-room"), seed.save())

  let failWrites = false
  ;(globalThis as unknown as { localStorage: unknown }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (failWrites) throw new Error("QuotaExceededError")
      store.set(k, v)
    },
    removeItem: (k: string) => store.delete(k),
  }

  try {
    const client = new RoomClient("v3-room", { onChange: () => {} })
    const getWarning = (): string | null => client.storageWarning
    assert.equal(client.doc.toString(), "v3 offline draft")

    // 2. Quota failure shows banner once; after Dismiss it does NOT reappear on the next keystroke!
    failWrites = true
    client.applyText("v3 offline draft!")
    assert.ok(getWarning()?.includes("storage"))

    client.clearNotice()
    assert.equal(getWarning(), null)

    client.applyText("v3 offline draft!!")
    assert.equal(getWarning(), null, "dismissed storage warning must stay dismissed")

    // If storage frees up later, warning resets so a future quota error warns again
    failWrites = false
    client.applyText("v3 offline draft!!!")
    assert.equal(getWarning(), null)

    failWrites = true
    client.applyText("v3 offline draft!!!!")
    assert.ok(getWarning()?.includes("storage"))

    client.destroy()
  } finally {
    ;(globalThis as unknown as { BroadcastChannel: unknown }).BroadcastChannel = origBC
    ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = origWS
    ;(globalThis as unknown as { localStorage: unknown }).localStorage = origLS
  }
})

test("v0.3 R4: Cocode packed SQLite storage persists compact runs, fails closed on corrupt rows, and reloads 250k history", async () => {
  const makeStorageDouble = (opts: { failInsertOnce?: boolean } = {}) => {
    const batches: string[] = []
    let failInsert = Boolean(opts.failInsertOnce)

    const storage: CocodeRoomStorage = {
      sql: {
        exec(query: string, ...bindings: unknown[]) {
          const q = query.trim()
          if (q.startsWith("CREATE TABLE")) return { toArray: () => [] }
          if (q.startsWith(`SELECT ops_json FROM ${COCODE_BATCHES_TABLE}`)) {
            return { toArray: () => batches.map((ops_json) => ({ ops_json })) }
          }
          if (q.startsWith(`INSERT INTO ${COCODE_BATCHES_TABLE}`)) {
            if (failInsert) {
              failInsert = false
              throw new Error("SQLITE_BUSY: simulated write failure")
            }
            batches.push(String(bindings[0]))
            return { toArray: () => [] }
          }
          throw new Error(`Unexpected SQL in test double: ${q}`)
        },
      },
      transactionSync<T>(closure: () => T): T {
        const snapshotLen = batches.length
        try {
          return closure()
        } catch (err) {
          batches.length = snapshotLen
          throw err
        }
      },
    }
    return { storage, batches }
  }

  // 1. Atomic write failure leaves zero partial rows; retry persists and reloads cleanly
  {
    const { storage, batches } = makeStorageDouble({ failInsertOnce: true })
    const doc = new FugueDoc(7)
    doc.insert(0, "Packed Cocode v3 draft!")
    const packed = doc.getPackedOpLog()

    assert.throws(() => appendCocodeBatchRows(storage, packed), /SQLITE_BUSY/)
    assert.equal(batches.length, 0)

    appendCocodeBatchRows(storage, packed)
    assert.equal(batches.length, 1)
    const room = await loadCocodeRoom("packed-v3-room", storage)
    assert.equal(room.getText(), "Packed Cocode v3 draft!")
  }

  // 2. Corrupt row or non-causal history fails closed (never silently opens empty)
  {
    const { storage, batches } = makeStorageDouble()
    batches.push("{not valid json")
    await assert.rejects(() => loadCocodeRoom("corrupt-room", storage))
  }
  {
    const { storage, batches } = makeStorageDouble()
    batches.push(JSON.stringify([["i", 2, 1, 99, 1, "r", "x"]]))
    await assert.rejects(() => loadCocodeRoom("orphan-room", storage))
  }

  // 3. 200k paste + delete persists in compact packed rows and reloads cleanly
  {
    const { storage, batches } = makeStorageDouble()
    const doc = new FugueDoc(11)
    doc.insert(0, "a".repeat(200_000))
    doc.delete(0, 200_000)
    appendCocodeBatchRows(storage, doc.getPackedOpLog())
    assert.equal(batches.length, 1)
    assert.ok(Buffer.byteLength(batches[0], "utf8") < 250 * 1024)
    const room = await loadCocodeRoom("scale-200k-room", storage)
    assert.equal(room.getText(), "")
    assert.equal(room.getNodeCount(), 200_001)
  }
})

test("Batch B: RoomClient coalesces queued keystrokes, reports syncing while unacked, and closes hung sockets on ack timeout", async () => {
  const origBC = globalThis.BroadcastChannel
  const origWS = globalThis.WebSocket
  const origLS = globalThis.localStorage
  const origWindow = (globalThis as unknown as { window?: unknown }).window

  const sentFrames: Array<{ wsIndex: number; msg: Record<string, unknown> }> = []
  const sockets: MockWs[] = []
  class MockWs {
    static OPEN = 1
    static CLOSED = 3
    readyState = 1
    wsIndex: number
    onopen: (() => void) | null = null
    onmessage: ((ev: { data: string }) => void) | null = null
    onclose: (() => void) | null = null
    onerror: (() => void) | null = null
    constructor(_url: string) {
      this.wsIndex = sockets.length
      sockets.push(this)
      queueMicrotask(() => this.onopen?.())
    }
    send(raw: string) {
      sentFrames.push({ wsIndex: this.wsIndex, msg: JSON.parse(raw) as Record<string, unknown> })
    }
    close() {
      if (this.readyState === 3) return
      this.readyState = 3
      this.onclose?.()
    }
  }

  ;(globalThis as unknown as { BroadcastChannel: undefined }).BroadcastChannel = undefined
  ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = MockWs
  ;(globalThis as unknown as { localStorage: undefined }).localStorage = undefined
  ;(globalThis as unknown as { window: unknown }).window = {
    location: { protocol: "http:", host: "localhost" },
    setTimeout,
    clearTimeout,
    addEventListener: () => {},
    removeEventListener: () => {},
  }

  try {
    const client = new RoomClient("coalesce-ack-room", {
      onChange: () => {},
      ackTimeoutMs: 60,
    })
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(sockets.length, 1)

    // Complete handshake
    const room = new SyncRoom({ roomId: "coalesce-ack-room" })
    room.connect("s1")
    const hello = sentFrames.find((f) => f.msg.type === "hello")
    assert.ok(hello)
    const hRes = room.handleHello("s1", hello.msg)
    assert.equal(hRes.ok, true)
    if (hRes.ok) {
      sockets[0].onmessage?.({ data: JSON.stringify(hRes.welcome) })
    }
    assert.equal(client.displayStatus, "online")

    // Type 20 single chars rapidly BEFORE any ack arrives -> 1st op sent immediately, remaining 19 queued
    for (let i = 0; i < 20; i++) {
      const prev = client.doc.toString()
      client.applyTextEdit(prev + "x", {
        prevSelectionStart: prev.length,
        prevSelectionEnd: prev.length,
        nextSelectionStart: prev.length + 1,
        nextSelectionEnd: prev.length + 1,
      })
    }
    assert.equal(client.displayStatus, "syncing", "unacked edits MUST report syncing, not online")
    const opsFramesBeforeAck = sentFrames.filter((f) => f.wsIndex === 0 && f.msg.type === "ops")
    assert.equal(opsFramesBeforeAck.length, 1)

    // Ack the 1st op -> remaining 19 MUST coalesce into ONE single ops message!
    const r1 = room.handleOps("s1", opsFramesBeforeAck[0].msg.ops)
    assert.equal(r1.ok, true)
    if (r1.ok) sockets[0].onmessage?.({ data: JSON.stringify(r1.ack) })

    const opsFramesAfterAck = sentFrames.filter((f) => f.wsIndex === 0 && f.msg.type === "ops")
    assert.equal(opsFramesAfterAck.length, 2, "remaining 19 queued keystrokes must coalesce into 1 batch")
    assert.equal(
      wirePackedLogLogicalLen(opsFramesAfterAck[1].msg.ops as WirePackedOp[]),
      19,
      "coalesced v3 wire batch must encode all 19 logical inserts",
    )
    assert.equal(
      (opsFramesAfterAck[1].msg.ops as unknown[]).length,
      1,
      "19 sequential keystrokes must compress into 1 insertRun tuple",
    )
    assert.equal(client.displayStatus, "syncing")

    // Do NOT ack batch #2 -> ack timeout (60ms) MUST close the hung socket!
    await new Promise((r) => setTimeout(r, 95))
    assert.equal(sockets[0].readyState, MockWs.CLOSED, "hung socket must close after ack timeout")
    assert.equal(client.displayStatus, "offline")

    client.destroy()
  } finally {
    ;(globalThis as unknown as { BroadcastChannel: unknown }).BroadcastChannel = origBC
    ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = origWS
    ;(globalThis as unknown as { localStorage: unknown }).localStorage = origLS
    ;(globalThis as unknown as { window: unknown }).window = origWindow
  }
})

test("Batch C: OpTimeline builds and renders 40,000-character history smoothly without O(N^2) stall", () => {
  const doc = new FugueDoc(1)
  const chunk = "word ".repeat(1_000) // 5,000 chars
  for (let i = 0; i < 8; i++) {
    doc.insert(doc.length, chunk)
  }
  doc.delete(10, 50)
  const ops = doc.getOpLog()
  assert.equal(ops.length, 40_050)

  const t0 = performance.now()
  const timeline = new OpTimeline(ops)
  const atStart = timeline.textAt(0)
  const atMid = timeline.textAt(20_000)
  const atEnd = timeline.textAt(ops.length)
  const elapsed = performance.now() - t0

  assert.equal(atStart, "")
  assert.equal(atMid.length, 20_000)
  assert.equal(atEnd, doc.toString())
  assert.ok(
    elapsed < 400,
    `40k OpTimeline construction + textAt(0/20k/end) took ${elapsed.toFixed(1)}ms (expected < 400ms)`,
  )
})
