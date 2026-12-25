import { test } from "node:test"
import assert from "node:assert/strict"
import {
  FugueDoc,
  SyncClient,
  SyncRoom,
  applyTextDiff,
  parseClientMessage,
  type FugueOp,
} from "fugue-lemmascript"
import {
  OpTimeline,
  buildHistoryCheckpoints,
  countChars,
  countWords,
  diffWords,
  replayOpsAt,
} from "../src/counter"
import {
  COCOUNT_ROOM_OPTIONS,
  generateRoomId,
  parseCocountServerMessage,
  sanitizeRoomId,
} from "../shared/protocol"
import { RoomClient } from "../src/sync"
import {
  LEGACY_KV_KEY,
  loadAndMigrateCocountRoom,
  type CocountRoomStorage,
} from "../worker/storage"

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

  for (const cp of cps) {
    assert.equal(replayOpsAt(ops, cp.opCount), cp.text)
    assert.equal(cp.words, countWords(cp.text))
    assert.equal(cp.chars, countChars(cp.text))
  }

  const timeline = new OpTimeline(ops, 8)
  assert.equal(timeline.opCount, ops.length)
  for (let k = 0; k <= ops.length; k++) {
    assert.equal(timeline.textAt(k), replayOpsAt(ops, k))
  }
  assert.ok(timeline.nextWordStop(0) > 0 && timeline.nextWordStop(0) < ops.length)
  assert.equal(timeline.prevWordStop(timeline.nextWordStop(0)), 0)
})

test("SyncRoom supports DO hibernation/restart via batch rows, offline DVV reconnect, save-failure 1011 recovery, and Restore A", async () => {
  const persistedBatchRows: string[] = []
  let failNextSave = false

  const makeRoom = () =>
    SyncRoom.fromOpBatches(
      persistedBatchRows.map((raw) => JSON.parse(raw) as FugueOp[]),
      { roomId: "abstract-room", ...COCOUNT_ROOM_OPTIONS },
    )

  const alice = new SyncClient({ roomId: "abstract-room" })
  const bob = new SyncClient({ roomId: "abstract-room" })

  // 1. Alice writes in a fresh room and persists as a single batch row (1 write per message!)
  let room = makeRoom()
  room.connect("a1")
  const ha1 = room.handleHello("a1", alice.createHelloMessage())
  assert.equal(ha1.ok, true)
  if (ha1.ok) alice.onWelcome(ha1.welcome)

  const aEdit1 = alice.applyLocalText("Draft abstract for review.")
  const aRes1 = await room.handleOpsAsync("a1", aEdit1.opsToSend, async (batch) => {
    persistedBatchRows.push(JSON.stringify(batch))
  })
  assert.equal(aRes1.ok, true)
  if (aRes1.ok) alice.onAck(aRes1.ack.keys)
  assert.equal(persistedBatchRows.length, 1, "entire message must persist as ONE batch row")
  assert.equal(room.getText(), "Draft abstract for review.")

  // 2. Simulate Durable Object hibernation/eviction: reload strictly from persisted batch rows
  room = makeRoom()
  room.connect("b1")
  const hb1 = room.handleHello("b1", bob.createHelloMessage())
  assert.equal(hb1.ok, true)
  if (hb1.ok) {
    assert.notEqual(parseCocountServerMessage(hb1.welcome), null)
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
    persistedBatchRows.push(JSON.stringify(batch))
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
        persistedBatchRows.push(JSON.stringify(batch))
      })
      assert.equal(ok.ok, true)
      if (ok.ok) {
        alice.onAck(ok.ack.keys)
        if (ok.broadcast) bob.onRemoteOps(ok.broadcast.ops)
      }
    }
  }
  assert.equal(room.getText(), "Draft abstract for review. (v1) + more")
  assert.equal(bob.getText(), "Draft abstract for review. (v1) + more")
  assert.equal(FugueDoc.treesEqual(alice.getDoc(), bob.getDoc()), true)

  // 4. Restore an earlier checkpoint cleanly via applyLocalText
  const cps = buildHistoryCheckpoints(alice.getDoc().getOpLog())
  const restore = alice.applyLocalText(cps[0].text)
  const rRestore = await room.handleOpsAsync("a3", restore.opsToSend, async (batch) => {
    persistedBatchRows.push(JSON.stringify(batch))
  })
  assert.equal(rRestore.ok, true)
  if (rRestore.ok) {
    alice.onAck(rRestore.ack.keys)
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

test("SyncRoom & parseClientMessage reject malformed ops like object values and accept emoji", () => {
  const room = new SyncRoom({ roomId: "validate-room", ...COCOUNT_ROOM_OPTIONS })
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
  const emojiOps = alice.applyLocalText("hi 😀").ops
  const res = room.handleOps("s1", emojiOps)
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

test("RoomClient undoes and redoes a replaced selection in ONE atomic press (via fugue v0.2)", () => {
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

test("RoomClient upgrades legacy v1 FugueDoc localStorage snapshot seamlessly & keeps dismissed storage warning dismissed", () => {
  const origBC = globalThis.BroadcastChannel
  const origWS = globalThis.WebSocket
  const origLS = globalThis.localStorage
  ;(globalThis as unknown as { BroadcastChannel: unknown }).BroadcastChannel = undefined
  ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = undefined

  // 1. Legacy v1 FugueDoc.save() upgrade
  const store = new Map<string, string>()
  const legacyDoc = new FugueDoc(12345)
  legacyDoc.insert(0, "legacy offline draft")
  store.set("cocount:v1:room:legacy-room", legacyDoc.save())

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
    const client = new RoomClient("legacy-room", { onChange: () => {} })
    const getWarning = (): string | null => client.storageWarning
    assert.equal(client.doc.toString(), "legacy offline draft")

    // 2. Quota failure shows banner once; after Dismiss it does NOT reappear on the next keystroke!
    failWrites = true
    client.applyText("legacy offline draft!")
    assert.ok(getWarning()?.includes("storage"))

    client.clearNotice()
    assert.equal(getWarning(), null)

    client.applyText("legacy offline draft!!")
    assert.equal(getWarning(), null, "dismissed storage warning must stay dismissed")

    // If storage frees up later, warning resets so a future quota error warns again
    failWrites = false
    client.applyText("legacy offline draft!!!")
    assert.equal(getWarning(), null)

    failWrites = true
    client.applyText("legacy offline draft!!!!")
    assert.ok(getWarning()?.includes("storage"))

    client.destroy()
  } finally {
    ;(globalThis as unknown as { BroadcastChannel: unknown }).BroadcastChannel = origBC
    ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = origWS
    ;(globalThis as unknown as { localStorage: unknown }).localStorage = origLS
  }
})

test("Wave 2: CoCount KV migration propagates SQLite write failures, retries cleanly, and rejects unresolved pending ops", async () => {
  const makeStorageDouble = (opts: { failInsertOnce?: boolean; failDeleteOnce?: boolean } = {}) => {
    const kv = new Map<string, unknown>()
    const batches: string[] = []
    let failInsert = Boolean(opts.failInsertOnce)
    let failDelete = Boolean(opts.failDeleteOnce)

    const storage: CocountRoomStorage = {
      sql: {
        exec(query: string, ...bindings: unknown[]) {
          const q = query.trim()
          if (q.startsWith("CREATE TABLE")) return { toArray: () => [] }
          if (q.includes("sqlite_master")) return { toArray: () => [] }
          if (q.startsWith("SELECT ops_json FROM fugue_batches")) {
            return { toArray: () => batches.map((ops_json) => ({ ops_json })) }
          }
          if (q.startsWith("INSERT INTO fugue_batches")) {
            if (failInsert) {
              failInsert = false
              throw new Error("SQLITE_BUSY: simulated migration write failure")
            }
            batches.push(String(bindings[0]))
            return { toArray: () => [] }
          }
          throw new Error(`Unexpected SQL in test double: ${q}`)
        },
      },
      async get<T>(key: string): Promise<T | undefined> {
        return kv.get(key) as T | undefined
      },
      async delete(key: string): Promise<boolean> {
        if (failDelete) {
          failDelete = false
          throw new Error("simulated KV delete failure")
        }
        return kv.delete(key)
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
    return { storage, kv, batches }
  }

  // 1. Failed SQLite insert MUST reject (never open empty writable room!), keep KV intact, and succeed on retry!
  {
    const { storage, kv, batches } = makeStorageDouble({ failInsertOnce: true })
    const legacy = new FugueDoc(7)
    legacy.insert(0, "Legacy CoCount draft!")
    kv.set(LEGACY_KV_KEY, legacy.save())

    await assert.rejects(
      () => loadAndMigrateCocountRoom("migrate-retry-room", storage),
      /SQLITE_BUSY/,
    )
    assert.equal(batches.length, 0, "Failed transaction must leave zero partial SQLite rows")
    assert.ok(kv.has(LEGACY_KV_KEY), "Legacy KV snapshot MUST be retained after failed SQLite insert")

    // Retry once transient error clears -> migrates cleanly and deletes legacy KV!
    const room = await loadAndMigrateCocountRoom("migrate-retry-room", storage)
    assert.equal(room.getText(), "Legacy CoCount draft!")
    assert.equal(batches.length, 1)
    assert.equal(kv.has(LEGACY_KV_KEY), false)
  }

  // 2. Crash between SQLite commit and KV delete recovers on next load without duplicating batch rows!
  {
    const { storage, kv, batches } = makeStorageDouble({ failDeleteOnce: true })
    const legacy = new FugueDoc(8)
    legacy.insert(0, "Crash before KV delete")
    kv.set(LEGACY_KV_KEY, legacy.save())

    await assert.rejects(
      () => loadAndMigrateCocountRoom("migrate-crash-room", storage),
      /simulated KV delete failure/,
    )
    assert.equal(batches.length, 1)
    assert.ok(kv.has(LEGACY_KV_KEY))

    const room = await loadAndMigrateCocountRoom("migrate-crash-room", storage)
    assert.equal(room.getText(), "Crash before KV delete")
    assert.equal(batches.length, 1, "Must not duplicate already-migrated SQLite batch rows")
    assert.equal(kv.has(LEGACY_KV_KEY), false)
  }

  // 3. Valid JSON KV snapshot with an unresolved missing parent MUST reject and retain the KV snapshot!
  {
    const { storage, kv, batches } = makeStorageDouble()
    const orphanSnapshot = JSON.stringify({
      version: 1,
      replicaId: 2,
      counter: 1,
      ops: [
        {
          tag: "insert",
          id: { replica: 2, counter: 1 },
          parent: { replica: 99, counter: 1 },
          side: "right",
          value: "x",
        },
      ],
      pending: [],
    })
    kv.set(LEGACY_KV_KEY, orphanSnapshot)

    await assert.rejects(
      () => loadAndMigrateCocountRoom("migrate-orphan-room", storage),
      /unresolved pending/,
    )
    assert.equal(batches.length, 0)
    assert.equal(kv.get(LEGACY_KV_KEY), orphanSnapshot, "Unresolved KV snapshot MUST remain intact")
  }

  // 4. Corrupt JSON KV snapshot MUST reject and retain the KV snapshot!
  {
    const { storage, kv, batches } = makeStorageDouble()
    kv.set(LEGACY_KV_KEY, "{not valid json")
    await assert.rejects(() => loadAndMigrateCocountRoom("migrate-corrupt-room", storage))
    assert.equal(batches.length, 0)
    assert.equal(kv.get(LEGACY_KV_KEY), "{not valid json")
  }

  // 5. Wave 2 follow-up: conflicting insert with same ID in SQLite vs KV MUST reject and keep BOTH intact!
  {
    const { storage, kv, batches } = makeStorageDouble()
    const legacy = new FugueDoc(77)
    legacy.insert(0, "A")
    const legacySaved = legacy.save()
    kv.set(LEGACY_KV_KEY, legacySaved)
    const conflicting = JSON.stringify(new FugueDoc(77).insert(0, "X"))
    batches.push(conflicting)

    await assert.rejects(
      () => loadAndMigrateCocountRoom("migrate-conflict-room", storage),
      /conflicts with stored operations/,
    )
    assert.equal(kv.get(LEGACY_KV_KEY), legacySaved)
    assert.deepEqual(batches, [conflicting])
  }

  // 6. Wave 2 follow-up: malformed legacy op (e.g. multi-char value "AB") MUST reject before writing SQLite!
  {
    const { storage, kv, batches } = makeStorageDouble()
    const legacy = new FugueDoc(77)
    legacy.insert(0, "A")
    const parsed = JSON.parse(legacy.save()) as { ops: Array<{ value?: string }> }
    parsed.ops[0].value = "AB"
    const malformed = JSON.stringify(parsed)
    kv.set(LEGACY_KV_KEY, malformed)

    await assert.rejects(
      () => loadAndMigrateCocountRoom("migrate-malformed-op-room", storage),
      /Corrupt operation in legacy KV snapshot/,
    )
    assert.equal(kv.get(LEGACY_KV_KEY), malformed)
    assert.equal(batches.length, 0)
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
    assert.equal((opsFramesAfterAck[1].msg.ops as unknown[]).length, 19)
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
