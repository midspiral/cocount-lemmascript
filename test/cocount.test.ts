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
import { sanitizeRoomId } from "../shared/protocol"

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
