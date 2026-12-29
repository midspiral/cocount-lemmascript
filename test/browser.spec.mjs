/**
 * Real Headless Chromium (Playwright) E2E Test Suite for `cocode-lemmascript`.
 *
 * Serves the real Vite-built `dist/` bundle alongside a live WebSocket server running
 * `fugue-lemmascript`'s `SyncRoom` (matching `worker/index.ts`), and verifies:
 *   1. Two real browsers typing concurrently at both ends lose ZERO characters (protects `flushSync`!)
 *   2. IME composition (`ni` -> `你好`) while another user edits mid-composition leaves zero `ni` artifact
 *   3. Server save failure -> `1011` close -> auto-reconnect resends failed edit + subsequent edits cleanly
 *   4. Dismissed "browser storage is full" banner stays dismissed on subsequent keystrokes
 */

import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { createServer } from "node:http"
import { extname, join, resolve } from "node:path"
import { chromium } from "playwright-core"
import { testMonaco } from "./monaco.mjs"
import { WebSocketServer } from "ws"
import { encodePackedLog, FugueDoc, packLog, SyncRoom } from "fugue-lemmascript"
import { COCODE_ROOM_OPTIONS, sanitizeRoomId } from "../shared/protocol.ts"

const DIST_DIR = resolve("dist")
if (!existsSync(join(DIST_DIR, "index.html"))) {
  throw new Error("Run `npm run build` before `npm run test:browser`")
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".json": "application/json",
}

function findChromeExecutable() {
  const candidates = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
  ].filter(Boolean)
  for (const p of candidates) {
    if (existsSync(p)) return p
  }
  return undefined // falls back to Playwright's bundled Chromium (used in CI)
}

function startTestServer() {
  const rooms = new Map()
  const socketsByRoom = new Map()
  const failSaveCounters = new Map()
  const pausedRooms = new Set()
  const delayedWelcomeCounts = new Map()
  const heldMessages = new Map()
  const helloDeletedCounts = new Map()
  let sidSeq = 0

  function getRoom(roomId) {
    let room = rooms.get(roomId)
    if (!room) {
      room = new SyncRoom({ roomId, ...COCODE_ROOM_OPTIONS })
      rooms.set(roomId, room)
      socketsByRoom.set(roomId, new Set())
    }
    return room
  }

  function broadcastPeers(roomId) {
    const set = socketsByRoom.get(roomId)
    if (!set) return
    const payload = JSON.stringify({ type: "peers", peers: set.size })
    for (const ws of set) {
      if (ws.readyState === 1) ws.send(payload)
    }
  }

  const httpServer = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1")
    let filePath = join(DIST_DIR, url.pathname === "/" ? "index.html" : url.pathname)
    if (!existsSync(filePath)) filePath = join(DIST_DIR, "index.html")
    const ext = extname(filePath)
    res.writeHead(200, { "Content-Type": MIME[ext] ?? "application/octet-stream" })
    res.end(readFileSync(filePath))
  })

  const wss = new WebSocketServer({ noServer: true })

  httpServer.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1")
    const m = url.pathname.match(/^\/api\/room\/([^/]+)\/ws$/)
    if (!m) {
      socket.destroy()
      return
    }
    const roomId = sanitizeRoomId(decodeURIComponent(m[1]))
    wss.handleUpgrade(req, socket, head, (ws) => {
      const room = getRoom(roomId)
      const set = socketsByRoom.get(roomId)
      const sid = `s${++sidSeq}`
      set.add(ws)
      room.connect(sid)
      broadcastPeers(roomId)

      const processMessage = async (raw) => {
        if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return
        if (raw.type === "hello") {
          const delCount = Array.isArray(raw.syncState?.deleted)
            ? raw.syncState.deleted.reduce(
                (sum, sp) => sum + (Array.isArray(sp) && typeof sp[2] === "number" ? sp[2] : 0),
                0,
              )
            : 0
          const counts = helloDeletedCounts.get(roomId) ?? []
          counts.push(delCount)
          helloDeletedCounts.set(roomId, counts)
          const r = room.handleHello(sid, raw)
          if (r.ok) {
            if (ws.readyState === 1) {
              ws.send(JSON.stringify(r.welcome))
              ws.send(JSON.stringify({ type: "peers", peers: set.size }))
            }
          } else if (ws.readyState === 1) {
            ws.send(JSON.stringify({ type: "error", message: `Sync handshake failed (${r.reason}).` }))
            ws.close(1008, r.reason)
          }
        } else if (raw.type === "ops") {
          const r = await room.handleOpsAsync(sid, raw.ops, async () => {
            const left = failSaveCounters.get(roomId) ?? 0
            if (left > 0) {
              failSaveCounters.set(roomId, left - 1)
              throw new Error("simulated SQLite write failure")
            }
          })
          if (r.ok) {
            if (ws.readyState === 1) ws.send(JSON.stringify(r.ack))
            if (r.broadcast) {
              const payload = JSON.stringify(r.broadcast)
              for (const peer of set) {
                if (peer !== ws && peer.readyState === 1) peer.send(payload)
              }
            }
          } else if (r.rejected) {
            if (ws.readyState === 1) ws.send(JSON.stringify(r.rejected))
          } else if (r.shouldCloseSocket) {
            if (ws.readyState === 1) {
              ws.send(
                JSON.stringify({
                  type: "error",
                  message: "Could not save your edit — reconnecting to retry.",
                }),
              )
              ws.close(1011, "save failed")
            }
          }
        }
      }

      ws.on("message", async (data) => {
        let raw
        try {
          raw = JSON.parse(String(data))
        } catch {
          return
        }
        if (raw?.type === "hello") {
          const delayLeft = delayedWelcomeCounts.get(roomId) ?? 0
          if (delayLeft > 0) {
            delayedWelcomeCounts.set(roomId, delayLeft - 1)
            // Keep this tab's handshake pending indefinitely until released or closed
            const q = heldMessages.get(roomId) ?? []
            q.push(() => processMessage(raw))
            heldMessages.set(roomId, q)
            return
          }
        }
        if (pausedRooms.has(roomId) && raw?.type === "ops") {
          const q = heldMessages.get(roomId) ?? []
          q.push(() => processMessage(raw))
          heldMessages.set(roomId, q)
          return
        }
        await processMessage(raw)
      })

      ws.on("close", () => {
        set.delete(ws)
        room.disconnect(sid)
        broadcastPeers(roomId)
      })
    })
  })

  return {
    httpServer,
    wss,
    getRoom,
    failNextSaves(roomId, count) {
      failSaveCounters.set(roomId, count)
    },
    pauseOps(roomId) {
      pausedRooms.add(roomId)
    },
    async resumeOps(roomId) {
      pausedRooms.delete(roomId)
      const q = heldMessages.get(roomId) ?? []
      heldMessages.delete(roomId)
      for (const fn of q) await fn()
    },
    delayNextWelcomes(roomId, count) {
      delayedWelcomeCounts.set(roomId, count)
    },
    dropRoomSockets(roomId) {
      const set = socketsByRoom.get(roomId)
      if (!set) return
      for (const ws of Array.from(set)) {
        try {
          ws.close(1011, "forced reconnect")
        } catch {
          // ignore
        }
      }
    },
    getHelloDeletedCounts(roomId) {
      return helloDeletedCounts.get(roomId) ?? []
    },
  }
}

const server = startTestServer()
await new Promise((res) => server.httpServer.listen(0, "127.0.0.1", res))
const port = server.httpServer.address().port
const baseUrl = `http://127.0.0.1:${port}`

const basicUrl = baseUrl + "/?editor=basic"

const executablePath = findChromeExecutable()
const browser = await chromium.launch({
  headless: true,
  ...(executablePath ? { executablePath } : {}),
})

try {
  await testMonaco(browser, baseUrl)
  // ── Test 1: Two real browsers typing concurrently at both ends (protects flushSync!) ──
  {
    const roomId = "browser-two-typists"
    const ctxA = await browser.newContext()
    const ctxB = await browser.newContext()
    const pageA = await ctxA.newPage()
    const pageB = await ctxB.newPage()

    await pageA.goto(`${basicUrl}#${roomId}`)
    await pageB.goto(`${basicUrl}#${roomId}`)

    const taA = pageA.locator("textarea")
    const taB = pageB.locator("textarea")
    await pageA.waitForFunction(() => document.body.innerText.includes("2 peers"))
    await pageB.waitForFunction(() => document.body.innerText.includes("2 peers"))

    // Seed a 600-char base document so both ends are far apart
    const seed = "word ".repeat(120)
    await taA.fill(seed)
    await pageB.waitForFunction((len) => document.querySelector("textarea")?.value.length === len, seed.length)

    // Place Alice at index 0 and Bob at the very end
    await taA.focus()
    await pageA.evaluate(() => {
      const el = document.querySelector("textarea")
      el.setSelectionRange(0, 0)
    })
    await taB.focus()
    await pageB.evaluate(() => {
      const el = document.querySelector("textarea")
      el.setSelectionRange(el.value.length, el.value.length)
    })

    // Type 150 chars concurrently from BOTH real Chromium instances!
    const count = 150
    await Promise.all([
      (async () => {
        for (let i = 0; i < count; i++) {
          await pageA.keyboard.type("A", { delay: 6 })
        }
      })(),
      (async () => {
        for (let i = 0; i < count; i++) {
          await pageB.keyboard.type("B", { delay: 6 })
        }
      })(),
    ])

    // Wait for both browsers to converge
    const expectedLen = seed.length + count * 2
    await pageA.waitForFunction((len) => document.querySelector("textarea")?.value.length === len, expectedLen, {
      timeout: 10_000,
    })
    await pageB.waitForFunction((len) => document.querySelector("textarea")?.value.length === len, expectedLen, {
      timeout: 10_000,
    })

    const valA = await taA.inputValue()
    const valB = await taB.inputValue()
    const valSrv = server.getRoom(roomId).getText()
    assert.equal(valA, valB)
    assert.equal(valA, valSrv)
    assert.equal(valA.length, expectedLen)
    assert.equal((valA.match(/A/g) ?? []).length, count)
    assert.equal((valA.match(/B/g) ?? []).length, count)

    await ctxA.close()
    await ctxB.close()
    console.log("ok   browser test 1: two real Chromium instances typing 150 chars each concurrently lost 0 chars")
  }

  // ── Test 2: IME composition mid-remote-edit leaves ZERO `ni` artifact ──
  {
    const roomId = "browser-ime-composition"
    const ctxA = await browser.newContext()
    const ctxB = await browser.newContext()
    const pageA = await ctxA.newPage()
    const pageB = await ctxB.newPage()

    await pageA.goto(`${basicUrl}#${roomId}`)
    await pageB.goto(`${basicUrl}#${roomId}`)
    await pageA.waitForFunction(() => document.body.innerText.includes("2 peers"))

    const taA = pageA.locator("textarea")
    const taB = pageB.locator("textarea")
    await taA.focus()

    // Start real Chromium CDP IME composition ("ni") on Peer A
    const cdpA = await ctxA.newCDPSession(pageA)
    await cdpA.send("Input.imeSetComposition", {
      text: "ni",
      selectionStart: 2,
      selectionEnd: 2,
    })

    // While Peer A is mid-composition, Peer B inserts "REMOTE "
    await taB.focus()
    await pageB.keyboard.type("REMOTE ")
    await new Promise((r) => setTimeout(r, 150))

    // Peer A commits "你好" via IME
    await cdpA.send("Input.insertText", { text: "你好" })

    await pageA.waitForFunction(
      () => {
        const v = document.querySelector("textarea")?.value ?? ""
        return v.includes("REMOTE ") && v.includes("你好")
      },
      undefined,
      { timeout: 5_000 },
    )
    await pageB.waitForFunction(
      () => {
        const v = document.querySelector("textarea")?.value ?? ""
        return v.includes("REMOTE ") && v.includes("你好")
      },
      undefined,
      { timeout: 5_000 },
    )

    const valA = await taA.inputValue()
    const valB = await taB.inputValue()
    assert.equal(valA, valB)
    assert.equal(valA.includes("ni"), false, `IME left corrupted preedit in ${JSON.stringify(valA)}`)
    assert.ok(valA === "REMOTE 你好" || valA === "你好REMOTE ", `unexpected IME merge: ${JSON.stringify(valA)}`)

    await ctxA.close()
    await ctxB.close()
    console.log("ok   browser test 2: IME composition mid-remote-edit converged cleanly with zero 'ni' corruption")
  }

  // ── Test 3: Save failure -> 1011 close -> auto-reconnect resends failed edit + later edits ──
  {
    const roomId = "browser-save-fail-1011"
    const ctxA = await browser.newContext()
    const ctxB = await browser.newContext()
    const pageA = await ctxA.newPage()
    const pageB = await ctxB.newPage()

    await pageA.goto(`${basicUrl}#${roomId}`)
    await pageB.goto(`${basicUrl}#${roomId}`)
    await pageA.waitForFunction(() => document.body.innerText.includes("2 peers"))

    // Make the next server write fail (triggers 1011 close on Peer A!)
    server.failNextSaves(roomId, 1)

    const taA = pageA.locator("textarea")
    const taB = pageB.locator("textarea")
    await taA.focus()
    await pageA.keyboard.type("X")

    // Peer A sees error notice briefly, reconnects automatically, and keeps typing "YZ"
    await new Promise((r) => setTimeout(r, 120))
    await pageA.keyboard.type("YZ")

    // Both "X" (the initially failed edit!) AND "YZ" (typed afterward!) must reach Peer B!
    await pageB.waitForFunction(
      () => document.querySelector("textarea")?.value === "XYZ",
      undefined,
      { timeout: 8_000 },
    )
    assert.equal(await taA.inputValue(), "XYZ")
    assert.equal(await taB.inputValue(), "XYZ")
    assert.equal(server.getRoom(roomId).getText(), "XYZ")

    await ctxA.close()
    await ctxB.close()
    console.log("ok   browser test 3: 1011 save-failure close auto-reconnected and synced both failed & follow-up edits")
  }

  // ── Test 4: Dismissed storage-full banner stays dismissed on subsequent keystrokes ──
  {
    const roomId = "browser-quota-dismiss"
    const ctx = await browser.newContext()
    await ctx.addInitScript(() => {
      Storage.prototype.setItem = function () {
        throw new DOMException("QuotaExceededError", "QuotaExceededError")
      }
    })
    const page = await ctx.newPage()
    await page.goto(`${basicUrl}#${roomId}`)

    const ta = page.locator("textarea")
    await ta.focus()
    await page.keyboard.type("a")

    const banner = page.locator('[role="alert"]')
    await banner.waitFor({ state: "visible", timeout: 3_000 })
    await banner.getByRole("button", { name: "Dismiss" }).click()
    await banner.waitFor({ state: "hidden", timeout: 3_000 })

    // Next keystrokes MUST NOT bring the dismissed storage warning back!
    await ta.focus()
    await page.keyboard.type("bc")
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(await banner.count(), 0)
    assert.equal(await ta.inputValue(), "abc")

    await ctx.close()
    console.log("ok   browser test 4: dismissed browser-storage-full banner stayed dismissed on next keystrokes")
  }

  // ── Test 5: Real browser Cmd/Ctrl+Z single-press replace undo + reload persistence ──
  {
    const roomId = "browser-undo-reload"
    const ctx = await browser.newContext()
    const page = await ctx.newPage()
    await page.goto(`${basicUrl}#${roomId}`)

    const ta = page.locator("textarea")
    await ta.focus()
    await page.keyboard.type("hello world")
    // Select "world" (6..11) and replace atomically with "there" (paste / selection replacement)
    await page.evaluate(() => {
      const el = document.querySelector("textarea")
      el.setSelectionRange(6, 11)
    })
    await page.keyboard.insertText("there")
    assert.equal(await ta.inputValue(), "hello there")

    // Single Ctrl/Meta+Z undoes the whole replacement straight back to "hello world"
    const mod = process.platform === "darwin" ? "Meta" : "Control"
    await page.keyboard.press(`${mod}+z`)
    await page.waitForFunction(
      () => document.querySelector("textarea")?.value === "hello world",
      undefined,
      { timeout: 3_000 },
    )

    // Wait for server ack then reload page -> synced doc persists cleanly
    await new Promise((r) => setTimeout(r, 150))
    await page.reload()
    await page.waitForFunction(
      () => document.querySelector("textarea")?.value === "hello world",
      undefined,
      { timeout: 5_000 },
    )

    await ctx.close()
    console.log("ok   browser test 5: real Chromium single-press replace undo & reload persistence")
  }

  // ── Test 6 (Wave 1 P1 #1): Selection-aware editing preserves Fugue non-interleaving & opposite deletes ──
  {
    // 6a. "apple" + concurrent "cat " & "dog " typed char-by-char at offset 0 -> "cat dog apple" / "dog cat apple"
    const roomId = "browser-non-interleaving"
    const ctxA = await browser.newContext()
    const ctxB = await browser.newContext()
    const pageA = await ctxA.newPage()
    const pageB = await ctxB.newPage()

    await pageA.goto(`${basicUrl}#${roomId}`)
    await pageB.goto(`${basicUrl}#${roomId}`)
    await pageA.waitForFunction(() => document.body.innerText.includes("2 peers"))

    const taA = pageA.locator("textarea")
    const taB = pageB.locator("textarea")
    await taA.focus()
    await pageA.keyboard.type("apple")
    await pageB.waitForFunction(() => document.querySelector("textarea")?.value === "apple")

    // Delay WS ops so both browsers type concurrently while disconnected from each other's ops
    server.pauseOps(roomId)
    await taA.focus()
    await pageA.evaluate(() => document.querySelector("textarea").setSelectionRange(0, 0))
    for (const ch of "cat ") await pageA.keyboard.type(ch)
    assert.equal(await taA.inputValue(), "cat apple")

    await taB.focus()
    await pageB.evaluate(() => document.querySelector("textarea").setSelectionRange(0, 0))
    for (const ch of "dog ") await pageB.keyboard.type(ch)
    assert.equal(await taB.inputValue(), "dog apple")

    await server.resumeOps(roomId)
    await pageA.waitForFunction(
      () => (document.querySelector("textarea")?.value.length ?? 0) === "cat dog apple".length,
      undefined,
      { timeout: 5_000 },
    )
    await pageB.waitForFunction(
      () => (document.querySelector("textarea")?.value.length ?? 0) === "cat dog apple".length,
      undefined,
      { timeout: 5_000 },
    )
    const valA = await taA.inputValue()
    const valB = await taB.inputValue()
    assert.equal(valA, valB)
    assert.ok(
      valA === "cat dog apple" || valA === "dog cat apple",
      `Words interleaved! Expected 'cat dog apple' or 'dog cat apple', got ${JSON.stringify(valA)}`,
    )
    await ctxA.close()
    await ctxB.close()

    // 6b. "aa" -> two browsers delete opposite 'a's via Backspace -> merges to "" (NEVER "a"!)
    const roomIdDel = "browser-opposite-delete"
    const ctxC = await browser.newContext()
    const ctxD = await browser.newContext()
    const pageC = await ctxC.newPage()
    const pageD = await ctxD.newPage()
    await pageC.goto(`${basicUrl}#${roomIdDel}`)
    await pageD.goto(`${basicUrl}#${roomIdDel}`)
    await pageC.waitForFunction(() => document.body.innerText.includes("2 peers"))
    const taC = pageC.locator("textarea")
    const taD = pageD.locator("textarea")
    await taC.focus()
    await pageC.keyboard.type("aa")
    await pageD.waitForFunction(() => document.querySelector("textarea")?.value === "aa")

    server.pauseOps(roomIdDel)
    await taC.focus()
    await pageC.evaluate(() => document.querySelector("textarea").setSelectionRange(1, 1))
    await pageC.keyboard.press("Backspace") // deletes first 'a'
    assert.equal(await taC.inputValue(), "a")

    await taD.focus()
    await pageD.evaluate(() => document.querySelector("textarea").setSelectionRange(2, 2))
    await pageD.keyboard.press("Backspace") // deletes second 'a'
    assert.equal(await taD.inputValue(), "a")

    await server.resumeOps(roomIdDel)
    await pageC.waitForFunction(() => document.querySelector("textarea")?.value === "", undefined, {
      timeout: 5_000,
    })
    await pageD.waitForFunction(() => document.querySelector("textarea")?.value === "", undefined, {
      timeout: 5_000,
    })
    assert.equal(server.getRoom(roomIdDel).getText(), "")
    await ctxC.close()
    await ctxD.close()
    console.log("ok   browser test 6: selection-aware editing preserved non-interleaving ('cat dog apple') & opposite deletes ('aa' -> '')")
  }

  // ── Test 7 (Wave 1 P1 #2): Offline Tab A -> BC to online Tab B -> Tab A closes -> Tab B appends 'B' -> "AB"! ──
  {
    const roomId = "browser-offline-tab-bc"
    server.delayNextWelcomes(roomId, 1) // First tab (Tab A) stays waiting for welcome!

    const sharedCtx = await browser.newContext()
    const tabA = await sharedCtx.newPage()
    await tabA.goto(`${basicUrl}#${roomId}`)
    // Wait briefly so Tab A's hello is held by server
    await new Promise((r) => setTimeout(r, 150))

    // Tab B in SAME browser context connects online immediately
    const tabB = await sharedCtx.newPage()
    await tabB.goto(`${basicUrl}#${roomId}`)
    await tabB.waitForFunction(() => document.querySelector(".dot.online") !== null, undefined, {
      timeout: 5_000,
    })

    // Offline Tab A types 'A' -> reaches online Tab B via BroadcastChannel
    const taA = tabA.locator("textarea")
    const taB = tabB.locator("textarea")
    await taA.focus()
    await tabA.keyboard.type("A")
    await tabB.waitForFunction(() => document.querySelector("textarea")?.value === "A", undefined, {
      timeout: 5_000,
    })

    // Close Tab A BEFORE Tab B types 'B'!
    await tabA.close()
    await taB.focus()
    await tabB.evaluate(() => {
      const el = document.querySelector("textarea")
      el.setSelectionRange(el.value.length, el.value.length)
    })
    await tabB.keyboard.type("B")

    // Server AND a fresh third browser context MUST both show "AB" (never empty!)
    await tabB.waitForFunction(() => document.querySelector("textarea")?.value === "AB", undefined, {
      timeout: 5_000,
    })
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(server.getRoom(roomId).getText(), "AB")

    const readerCtx = await browser.newContext()
    const readerPage = await readerCtx.newPage()
    await readerPage.goto(`${basicUrl}#${roomId}`)
    await readerPage.waitForFunction(() => document.querySelector("textarea")?.value === "AB", undefined, {
      timeout: 5_000,
    })
    await readerCtx.close()
    await sharedCtx.close()
    console.log("ok   browser test 7: online Tab B forwarded offline Tab A's BC edit before dependent 'B' -> 'AB'")
  }

  // ── Test 8 (Wave 1 P1 #4): Room with 50,001 deleted tombstones remains joinable & reloadable! ──
  {
    const roomId = "browser-50k-tombstones"
    const room = server.getRoom(roomId)
    const seedDoc = new FugueDoc(99)
    const ins = seedDoc.insert(0, "x".repeat(50_001))
    const del = seedDoc.delete(0, 50_001)
    room.connect("seeder")
    for (let i = 0; i < ins.length; i += 2_000) {
      const r = room.handleOps("seeder", encodePackedLog(packLog(ins.slice(i, i + 2_000))))
      assert.equal(r.ok, true)
    }
    for (let i = 0; i < del.length; i += 2_000) {
      const r = room.handleOps("seeder", encodePackedLog(packLog(del.slice(i, i + 2_000))))
      assert.equal(r.ok, true)
    }
    room.disconnect("seeder")
    assert.equal(room.getText(), "")
    const delSpans = room.getDoc().getSyncState().deleted
    assert.equal(delSpans.length, 1, "50,001 contiguous tombstones must compress to 1 wire span")
    assert.equal(delSpans[0][2], 50_001)

    const ctx = await browser.newContext()
    const page = await ctx.newPage()
    await page.goto(`${basicUrl}#${roomId}`)
    await page.waitForFunction(() => document.querySelector(".dot.online") !== null, undefined, {
      timeout: 15_000,
    })
    const ta = page.locator("textarea")
    await ta.focus()
    await page.keyboard.type("ok")
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(room.getText(), "ok")

    // Force in-page WebSocket disconnect & reconnect so returning client sends ALL 50,001 deleted IDs!
    server.dropRoomSockets(roomId)
    await page.waitForFunction(() => document.querySelector(".dot.online") === null, undefined, {
      timeout: 5_000,
    })
    await page.waitForFunction(() => document.querySelector(".dot.online") !== null, undefined, {
      timeout: 15_000,
    })
    const helloCounts = server.getHelloDeletedCounts(roomId)
    assert.ok(
      helloCounts.some((c) => c >= 50_001),
      `Expected returning client hello with >= 50,001 deleted IDs, got ${JSON.stringify(helloCounts)}`,
    )
    assert.equal(await ta.inputValue(), "ok")

    // Reload also opens cleanly
    await page.reload()
    await page.waitForFunction(() => document.querySelector("textarea")?.value === "ok", undefined, {
      timeout: 15_000,
    })
    await page.waitForFunction(() => document.querySelector(".dot.online") !== null, undefined, {
      timeout: 15_000,
    })
    await ctx.close()
    console.log("ok   browser test 8: room with 50,001 deleted IDs reconnected (sending 50,001 IDs in hello) and reloaded cleanly")
  }

  // ── Test 9 (Wave 1.1 Fix #1): Late parent P + BC replacement X -> A + Tab A closes + Tab B appends B -> "PAB"! ──
  {
    const roomId = "browser-late-parent-bc"
    const ctxC = await browser.newContext()
    const pageC = await ctxC.newPage()
    const sharedCtx = await browser.newContext()
    const tabA = await sharedCtx.newPage()
    const tabB = await sharedCtx.newPage()

    // Hold Tab A's outgoing `ops` when `holdTabAOps` is true, and hold Tab B's incoming `ops` when `holdTabBIncoming` is true
    let holdTabAOps = false
    let holdTabBIncoming = false
    const heldForTabB = []

    await tabA.routeWebSocket(new RegExp(`/api/room/${roomId}/ws`), (ws) => {
      const upstream = ws.connectToServer()
      ws.onMessage((msg) => {
        try {
          const parsed = JSON.parse(String(msg))
          if (holdTabAOps && parsed.type === "ops") return
        } catch {
          // ignore
        }
        upstream.send(msg)
      })
      upstream.onMessage((msg) => ws.send(msg))
    })

    await tabB.routeWebSocket(new RegExp(`/api/room/${roomId}/ws`), (ws) => {
      const upstream = ws.connectToServer()
      ws.onMessage((msg) => upstream.send(msg))
      upstream.onMessage((msg) => {
        try {
          const parsed = JSON.parse(String(msg))
          if (holdTabBIncoming && parsed.type === "ops") {
            heldForTabB.push(() => ws.send(msg))
            return
          }
        } catch {
          // ignore
        }
        ws.send(msg)
      })
    })

    await pageC.goto(`${basicUrl}#${roomId}`)
    await tabA.goto(`${basicUrl}#${roomId}`)
    await tabB.goto(`${basicUrl}#${roomId}`)
    await pageC.waitForFunction(() => document.body.innerText.includes("3 peers"))
    await tabA.waitForFunction(() => document.querySelector(".dot.online") !== null)
    await tabB.waitForFunction(() => document.querySelector(".dot.online") !== null)

    // Seed "X" to all 3
    const taC = pageC.locator("textarea")
    const taA = tabA.locator("textarea")
    const taB = tabB.locator("textarea")
    await taC.focus()
    await pageC.keyboard.type("X")
    await tabA.waitForFunction(() => document.querySelector("textarea")?.value === "X")
    await tabB.waitForFunction(() => document.querySelector("textarea")?.value === "X")

    // Hold P from reaching Tab B over WS, and hold Tab A's subsequent upstream ops
    holdTabBIncoming = true
    await taC.focus()
    await pageC.evaluate(() => document.querySelector("textarea").setSelectionRange(0, 0))
    await pageC.keyboard.type("P")
    await tabA.waitForFunction(() => document.querySelector("textarea")?.value === "PX")
    assert.equal(await taB.inputValue(), "X")

    // Tab A replaces "X" with "A" while upstream WS is held -> broadcasts [insert A (parent P), delete X] to Tab B -> closes!
    holdTabAOps = true
    await taA.focus()
    await tabA.evaluate(() => document.querySelector("textarea").setSelectionRange(1, 2))
    await tabA.keyboard.type("A")
    assert.equal(await taA.inputValue(), "PA")
    await new Promise((r) => setTimeout(r, 150))
    // Tab B MUST have deferred the whole replacement (still "X", NOT ""!)
    assert.equal(await taB.inputValue(), "X")
    assert.equal(server.getRoom(roomId).getText(), "PX")
    await tabA.close()

    // Now release P to Tab B -> Tab B integrates P, drains [insert A, delete X] atomically, and forwards it!
    holdTabBIncoming = false
    for (const deliver of heldForTabB.splice(0)) deliver()
    await tabB.waitForFunction(() => document.querySelector("textarea")?.value === "PA", undefined, {
      timeout: 5_000,
    })

    // Tab B appends "B"
    await taB.focus()
    await tabB.evaluate(() => {
      const el = document.querySelector("textarea")
      el.setSelectionRange(el.value.length, el.value.length)
    })
    await tabB.keyboard.type("B")

    // Server AND fresh reader MUST see "PAB" (never "P"!)
    await pageC.waitForFunction(() => document.querySelector("textarea")?.value === "PAB", undefined, {
      timeout: 5_000,
    })
    assert.equal(await taB.inputValue(), "PAB")
    assert.equal(server.getRoom(roomId).getText(), "PAB")

    await ctxC.close()
    await sharedCtx.close()
    console.log("ok   browser test 9: late-parent peer replacement deferred atomically and relayed before dependent 'B' -> 'PAB'")
  }

  // ── Test 10 (Wave 1.1 Fix #3): Native browser Undo after select-all preserves peer's deletion -> "ac" (never "abc") ──
  {
    const roomId = "browser-native-undo"
    const ctxA = await browser.newContext()
    const ctxB = await browser.newContext()
    const pageA = await ctxA.newPage()
    const pageB = await ctxB.newPage()

    await pageA.goto(`${basicUrl}#${roomId}`)
    await pageB.goto(`${basicUrl}#${roomId}`)
    await pageA.waitForFunction(() => document.body.innerText.includes("2 peers"))

    const taA = pageA.locator("textarea")
    const taB = pageB.locator("textarea")
    await taA.focus()
    await pageA.keyboard.type("abc")
    await pageB.waitForFunction(() => document.querySelector("textarea")?.value === "abc")

    await pageA.keyboard.type("x")
    await pageB.waitForFunction(() => document.querySelector("textarea")?.value === "abcx")

    // Pause ops so Alice's native Undo and Bob's deletion of 'b' happen concurrently
    server.pauseOps(roomId)

    // Alice selects ALL [0, 4] and invokes browser native Undo (`document.execCommand("undo")`)
    await taA.focus()
    await pageA.evaluate(() => {
      const el = document.querySelector("textarea")
      el.setSelectionRange(0, el.value.length)
      document.execCommand("undo")
    })
    assert.equal(await taA.inputValue(), "abc")

    // Bob deletes 'b'
    await taB.focus()
    await pageB.evaluate(() => document.querySelector("textarea").setSelectionRange(2, 2))
    await pageB.keyboard.press("Backspace")
    assert.equal(await taB.inputValue(), "acx")

    await server.resumeOps(roomId)
    await pageA.waitForFunction(() => document.querySelector("textarea")?.value === "ac", undefined, {
      timeout: 5_000,
    })
    await pageB.waitForFunction(() => document.querySelector("textarea")?.value === "ac", undefined, {
      timeout: 5_000,
    })
    assert.equal(server.getRoom(roomId).getText(), "ac")

    await ctxA.close()
    await ctxB.close()
    console.log("ok   browser test 10: native browser Undo after select-all preserved Bob's deletion -> 'ac'")
  }

  // ── Test 11 (Wave 1.2 #1a): Parent P arrives after 257 dependent BC keystrokes -> ALL 257 survive! ──
  {
    const roomId = "browser-defer-257"
    const ctxC = await browser.newContext()
    const pageC = await ctxC.newPage()
    const sharedCtx = await browser.newContext()
    const tabA = await sharedCtx.newPage()
    const tabB = await sharedCtx.newPage()

    let holdTabAOps = false
    let holdTabBIncoming = false
    const heldForTabB = []

    await tabA.routeWebSocket(new RegExp(`/api/room/${roomId}/ws`), (ws) => {
      const upstream = ws.connectToServer()
      ws.onMessage((msg) => {
        try {
          const parsed = JSON.parse(String(msg))
          if (holdTabAOps && parsed.type === "ops") return
        } catch {
          // ignore
        }
        upstream.send(msg)
      })
      upstream.onMessage((msg) => ws.send(msg))
    })

    await tabB.routeWebSocket(new RegExp(`/api/room/${roomId}/ws`), (ws) => {
      const upstream = ws.connectToServer()
      ws.onMessage((msg) => upstream.send(msg))
      upstream.onMessage((msg) => {
        try {
          const parsed = JSON.parse(String(msg))
          if (holdTabBIncoming && parsed.type === "ops") {
            heldForTabB.push(() => ws.send(msg))
            return
          }
        } catch {
          // ignore
        }
        ws.send(msg)
      })
    })

    await pageC.goto(`${basicUrl}#${roomId}`)
    await tabA.goto(`${basicUrl}#${roomId}`)
    await tabB.goto(`${basicUrl}#${roomId}`)
    await pageC.waitForFunction(() => document.body.innerText.includes("3 peers"))
    await tabA.waitForFunction(() => document.querySelector(".dot.online") !== null)
    await tabB.waitForFunction(() => document.querySelector(".dot.online") !== null)

    // Hold P from reaching Tab B over WS
    holdTabBIncoming = true
    const taC = pageC.locator("textarea")
    const taA = tabA.locator("textarea")
    const taB = tabB.locator("textarea")
    await taC.focus()
    await pageC.keyboard.type("P")
    await tabA.waitForFunction(() => document.querySelector("textarea")?.value === "P")
    assert.equal(await taB.inputValue(), "")

    // Hold Tab A's upstream WS ops while Tab A types 257 individual dependent keystrokes!
    holdTabAOps = true
    const payload = Array.from({ length: 257 }, (_, i) => String.fromCharCode(97 + (i % 26))).join("")
    await taA.focus()
    await tabA.evaluate(() => document.querySelector("textarea").setSelectionRange(1, 1))
    await tabA.keyboard.type(payload)
    assert.equal(await taA.inputValue(), "P" + payload)
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(await taB.inputValue(), "")
    await tabA.close()

    // Now release P to Tab B -> all 257 deferred keystrokes MUST drain and reach the server!
    holdTabBIncoming = false
    for (const deliver of heldForTabB.splice(0)) deliver()
    const expected = "P" + payload
    await tabB.waitForFunction(
      (exp) => document.querySelector("textarea")?.value === exp,
      expected,
      { timeout: 10_000 },
    )
    await pageC.waitForFunction(
      (exp) => document.querySelector("textarea")?.value === exp,
      expected,
      { timeout: 10_000 },
    )
    assert.equal(server.getRoom(roomId).getText(), expected)

    await ctxC.close()
    await sharedCtx.close()
    console.log("ok   browser test 11: all 257 deferred BC keystrokes survived once parent P arrived")
  }

  // ── Test 12 (Wave 1.2 #1b): Receiving tab disconnects & reloads BEFORE parent P arrives -> replacement survives! ──
  {
    const roomId = "browser-defer-reload"
    const ctxC = await browser.newContext()
    const pageC = await ctxC.newPage()
    const sharedCtx = await browser.newContext()
    const tabA = await sharedCtx.newPage()
    const tabB = await sharedCtx.newPage()

    let holdTabAOps = false
    let holdTabBIncoming = false

    await tabA.routeWebSocket(new RegExp(`/api/room/${roomId}/ws`), (ws) => {
      const upstream = ws.connectToServer()
      ws.onMessage((msg) => {
        try {
          const parsed = JSON.parse(String(msg))
          if (holdTabAOps && parsed.type === "ops") return
        } catch {
          // ignore
        }
        upstream.send(msg)
      })
      upstream.onMessage((msg) => ws.send(msg))
    })

    await tabB.routeWebSocket(new RegExp(`/api/room/${roomId}/ws`), (ws) => {
      const upstream = ws.connectToServer()
      ws.onMessage((msg) => upstream.send(msg))
      upstream.onMessage((msg) => {
        try {
          const parsed = JSON.parse(String(msg))
          if (holdTabBIncoming && parsed.type === "ops") return
        } catch {
          // ignore
        }
        ws.send(msg)
      })
    })

    await pageC.goto(`${basicUrl}#${roomId}`)
    await tabA.goto(`${basicUrl}#${roomId}`)
    await tabB.goto(`${basicUrl}#${roomId}`)
    await pageC.waitForFunction(() => document.body.innerText.includes("3 peers"))
    await tabA.waitForFunction(() => document.querySelector(".dot.online") !== null)
    await tabB.waitForFunction(() => document.querySelector(".dot.online") !== null)

    const taC = pageC.locator("textarea")
    const taA = tabA.locator("textarea")
    const taB = tabB.locator("textarea")
    await taC.focus()
    await pageC.keyboard.type("X")
    await tabA.waitForFunction(() => document.querySelector("textarea")?.value === "X")
    await tabB.waitForFunction(() => document.querySelector("textarea")?.value === "X")

    // Hold P from reaching Tab B over WS
    holdTabBIncoming = true
    await taC.focus()
    await pageC.evaluate(() => document.querySelector("textarea").setSelectionRange(0, 0))
    await pageC.keyboard.type("P")
    await tabA.waitForFunction(() => document.querySelector("textarea")?.value === "PX")
    assert.equal(await taB.inputValue(), "X")

    // Tab A replaces X -> A while upstream WS is held -> broadcasts to Tab B -> closes!
    holdTabAOps = true
    await taA.focus()
    await tabA.evaluate(() => document.querySelector("textarea").setSelectionRange(1, 2))
    await tabA.keyboard.type("A")
    assert.equal(await taA.inputValue(), "PA")
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(await taB.inputValue(), "X")
    await tabA.close()

    // Tab B disconnects and RELOADS before P ever reached the old Tab B!
    holdTabBIncoming = false
    await tabB.reload()
    await tabB.waitForFunction(() => document.querySelector("textarea")?.value === "PA", undefined, {
      timeout: 10_000,
    })
    await pageC.waitForFunction(() => document.querySelector("textarea")?.value === "PA", undefined, {
      timeout: 10_000,
    })
    assert.equal(server.getRoom(roomId).getText(), "PA")

    await ctxC.close()
    await sharedCtx.close()
    console.log("ok   browser test 12: deferred peer replacement survived disconnect + reload before parent arrived -> 'PA'")
  }

  // ── Test 13 (Wave 3): Collaborative Redo preserves peer's deletion ('ab' -> B deletes 'b' -> A Undo -> Redo -> 'a') ──
  {
    const roomId = "browser-collab-redo"
    const ctxA = await browser.newContext()
    const ctxB = await browser.newContext()
    const pageA = await ctxA.newPage()
    const pageB = await ctxB.newPage()

    await pageA.goto(`${basicUrl}#${roomId}`)
    await pageB.goto(`${basicUrl}#${roomId}`)
    await pageA.waitForFunction(() => document.body.innerText.includes("2 peers"))

    const taA = pageA.locator("textarea")
    const taB = pageB.locator("textarea")
    await taA.focus()
    await pageA.keyboard.insertText("ab")
    await pageB.waitForFunction(() => document.querySelector("textarea")?.value === "ab", undefined, {
      timeout: 5_000,
    })

    // Bob deletes 'b' -> both see 'a'
    await taB.focus()
    await pageB.evaluate(() => document.querySelector("textarea").setSelectionRange(2, 2))
    await pageB.keyboard.press("Backspace")
    await pageA.waitForFunction(() => document.querySelector("textarea")?.value === "a", undefined, {
      timeout: 5_000,
    })

    // Alice presses Cmd/Ctrl+Z (Undo) -> "", then Cmd/Ctrl+Shift+Z (Redo) -> MUST stay "a" (not "ab"!)
    const mod = process.platform === "darwin" ? "Meta" : "Control"
    await taA.focus()
    await pageA.keyboard.press(`${mod}+KeyZ`)
    await pageB.waitForFunction(() => document.querySelector("textarea")?.value === "", undefined, {
      timeout: 5_000,
    })

    await pageA.keyboard.press(`${mod}+Shift+KeyZ`)
    await pageB.waitForFunction(() => document.querySelector("textarea")?.value === "a", undefined, {
      timeout: 5_000,
    })
    assert.equal(await taA.inputValue(), "a")
    assert.equal(await taB.inputValue(), "a")
    assert.equal(server.getRoom(roomId).getText(), "a")

    await ctxA.close()
    await ctxB.close()
    console.log("ok   browser test 13: collaborative Redo preserved Bob's deletion of 'b' -> 'a'")
  }

  // ── Test 14 (Batch B #6): Non-empty selection does NOT grow over a peer's insert before it ──
  {
    const roomId = "browser-selection-bias"
    const ctxA = await browser.newContext()
    const ctxB = await browser.newContext()
    const pageA = await ctxA.newPage()
    const pageB = await ctxB.newPage()

    await pageA.goto(`${basicUrl}#${roomId}`)
    await pageB.goto(`${basicUrl}#${roomId}`)
    await pageA.waitForFunction(() => document.body.innerText.includes("2 peers"))

    const taA = pageA.locator("textarea")
    const taB = pageB.locator("textarea")
    await taA.focus()
    await pageA.keyboard.insertText("hello world")
    await pageB.waitForFunction(() => document.querySelector("textarea")?.value === "hello world")

    // Alice selects "world" [6, 11]
    await taA.focus()
    await pageA.evaluate(() => document.querySelector("textarea").setSelectionRange(6, 11))

    // Bob inserts "big " right before "world" (index 6) -> "hello big world"
    await taB.focus()
    await pageB.evaluate(() => document.querySelector("textarea").setSelectionRange(6, 6))
    await pageB.keyboard.insertText("big ")
    await pageA.waitForFunction(() => document.querySelector("textarea")?.value === "hello big world")

    // Alice's selection MUST still cover ONLY "world" [10, 15], NOT "big world"!
    const sel = await pageA.evaluate(() => {
      const el = document.querySelector("textarea")
      return {
        start: el.selectionStart,
        end: el.selectionEnd,
        selected: el.value.slice(el.selectionStart, el.selectionEnd),
      }
    })
    assert.equal(sel.selected, "world", `Selection expanded over peer's insert: ${JSON.stringify(sel)}`)

    // Typing "earth" replaces ONLY "world" -> "hello big earth"
    await pageA.keyboard.insertText("earth")
    await pageB.waitForFunction(() => document.querySelector("textarea")?.value === "hello big earth")
    assert.equal(await taA.inputValue(), "hello big earth")

    await ctxA.close()
    await ctxB.close()
    console.log("ok   browser test 14: non-empty selection stayed on 'world' when peer inserted 'big ' before it")
  }

  // ── Test 15 (Batch B #4 & #5): Queued typing coalesces under latency & shows 'syncing' until acked ──
  {
    const roomId = "browser-coalesce-syncing"
    const ctx = await browser.newContext()
    const page = await ctx.newPage()

    let opsMsgCount = 0
    await page.routeWebSocket(new RegExp(`/api/room/${roomId}/ws`), (ws) => {
      const upstream = ws.connectToServer()
      ws.onMessage((msg) => {
        try {
          const parsed = JSON.parse(String(msg))
          if (parsed.type === "ops") {
            opsMsgCount += 1
            setTimeout(() => upstream.send(msg), 120)
            return
          }
        } catch {
          // ignore
        }
        upstream.send(msg)
      })
      upstream.onMessage((msg) => ws.send(msg))
    })

    await page.goto(`${basicUrl}#${roomId}`)
    await page.waitForFunction(() => document.querySelector(".dot.online") !== null)

    const ta = page.locator("textarea")
    await ta.focus()
    await page.keyboard.type("a".repeat(30), { delay: 5 })

    // While unacked under 120ms latency, status MUST show "syncing" (NOT "online"!)
    const sawSyncing = await page.evaluate(() => document.querySelector(".dot.syncing") !== null)
    assert.equal(sawSyncing, true, "Must show syncing status while edits are unacked")

    // Wait for all 30 chars to settle back to online
    await page.waitForFunction(
      () => document.querySelector(".dot.online") !== null,
      undefined,
      { timeout: 5_000 },
    )
    assert.equal(server.getRoom(roomId).getText(), "a".repeat(30))
    assert.ok(
      opsMsgCount <= 8,
      `Expected coalesced ops messages (<= 8 for 30 rapid keystrokes), sent ${opsMsgCount}`,
    )

    await ctx.close()
    console.log(`ok   browser test 15: 30 rapid keystrokes coalesced into ${opsMsgCount} msgs & showed 'syncing' until acked`)
  }

  // ── Test 16 (Batch B Back button): /myroom -> New -> Back restores /myroom editor state ──
  {
    const ctx = await browser.newContext()
    const page = await ctx.newPage()

    await page.goto(`${baseUrl}/myroom-back-test?editor=basic`)
    await page.waitForFunction(() => document.querySelector(".dot.online") !== null)
    const ta = page.locator("textarea")
    await ta.focus()
    await page.keyboard.insertText("ROOM_ONE")
    await page.waitForFunction(() => document.querySelector(".dot.online") !== null)

    // Click New -> navigates to #fresh
    await page.getByRole("button", { name: "New" }).click()
    await page.waitForFunction(() => document.querySelector("textarea")?.value === "")
    await page.waitForFunction(() => document.querySelector(".dot.online") !== null)
    await page.locator("textarea").focus()
    await page.keyboard.insertText("ROOM_TWO")
    await page.waitForFunction(() => document.querySelector(".dot.online") !== null)

    // Press browser Back -> URL returns to /myroom-back-test AND editor MUST show ROOM_ONE!
    await page.goBack()
    await page.waitForFunction(
      () => document.querySelector("textarea")?.value === "ROOM_ONE",
      undefined,
      { timeout: 5_000 },
    )
    assert.ok(new URL(page.url()).pathname === "/myroom-back-test")

    await ctx.close()
    console.log("ok   browser test 16: browser Back from New (#fresh) to /myroom-back-test switched editor back to ROOM_ONE")
  }

  // ── Test 17 (R4 v0.3): 200,000-character paste + delete persists in Chromium localStorage with ZERO QuotaExceededError ──
  {
    const roomId = "browser-r4-200k-storage"
    const room = server.getRoom(roomId)
    const seed = new FugueDoc(42)
    seed.insert(0, "a".repeat(200_000))
    seed.delete(0, 200_000)
    seed.insert(0, "survived-200k")
    const seeded = room.getDoc().applyPackedBatchChecked(seed.getPackedOpLog())
    assert.equal(seeded.ok, true)

    const ctx = await browser.newContext()
    const page = await ctx.newPage()
    await page.goto(`${basicUrl}#${roomId}`)
    await page.waitForFunction(
      () => document.querySelector("textarea")?.value === "survived-200k",
      undefined,
      { timeout: 15_000 },
    )
    await page.waitForFunction(() => document.querySelector(".dot.online") !== null, undefined, {
      timeout: 15_000,
    })

    // Verify ZERO storage quota banner and compact localStorage snapshot (< 250 KiB for 200k paste+delete!)
    const { hasBanner, savedBytes } = await page.evaluate((id) => {
      const saved = localStorage.getItem(`cocode:v3:room:${id}`) ?? ""
      return {
        hasBanner: document.querySelector(".notice-banner") !== null,
        savedBytes: new TextEncoder().encode(saved).length,
      }
    }, roomId)
    assert.equal(hasBanner, false, "v0.3 compressed snapshot must NOT trigger Chromium QuotaExceededError!")
    assert.ok(savedBytes > 0 && savedBytes < 250 * 1024, `expected compact snapshot < 250 KiB, got ${savedBytes} B`)

    // Reload from localStorage + reconnect -> exact state preserved!
    await page.reload()
    await page.waitForFunction(
      () => document.querySelector("textarea")?.value === "survived-200k",
      undefined,
      { timeout: 15_000 },
    )
    await page.waitForFunction(() => document.querySelector(".dot.online") !== null, undefined, {
      timeout: 15_000 },
    )
    await ctx.close()
    console.log(
      `ok   browser test 17: 200k paste+delete persisted in Chromium localStorage (${(savedBytes / 1024).toFixed(1)} KiB, zero QuotaExceededError) and reloaded cleanly`,
    )
  }

  // ── Editor controls, keyboard exit, and scrolled mobile gutter ──
  {
    const ctx = await browser.newContext()
    const page = await ctx.newPage()
    await page.goto(basicUrl + "#browser-code-editing")
    await page.locator(".dot.online").waitFor()
    const ta = page.getByRole("textbox", { name: "Collaborative code editor" })
    await ta.waitFor()
    assert.equal(await ta.getAttribute("wrap"), "off")
    assert.equal(await ta.getAttribute("spellcheck"), "false")
    assert.equal(await ta.getAttribute("autocapitalize"), "off")
    assert.equal(await ta.getAttribute("autocorrect"), "off")
    assert.equal(await page.locator(".position").innerText(), "Ln 1, Col 1")
    await ta.fill("function double(x) {")
    await ta.press("Enter")
    assert.equal(await ta.inputValue(), "function double(x) {\n  ")
    await page.keyboard.insertText("return x * 2")
    await ta.press("Enter")
    await ta.press("Shift+Tab")
    await page.keyboard.insertText("}")
    assert.equal(await ta.inputValue(), "function double(x) {\n  return x * 2\n}")
    assert.equal(await page.locator(".position").innerText(), "Ln 3, Col 2")
    assert.equal(await page.locator(".gutter .current").innerText(), "3")
    await ta.press("Tab")
    assert.ok((await ta.inputValue()).endsWith("}  "))
    await ta.press("Escape")
    await page.keyboard.press("Tab")
    assert.equal(await page.locator(".diff-toggle").evaluate(el => el === document.activeElement), true)

    await page.setViewportSize({ width: 375, height: 667 })
    await ta.fill(Array.from({ length: 85 }, (_, i) => "line " + i + " // " + "x".repeat(100)).join("\n"))
    await ta.evaluate(el => {
      el.scrollTop = 10 * parseFloat(getComputedStyle(el).lineHeight)
      el.scrollLeft = 70
    })
    await page.waitForFunction(() => {
      const el = document.querySelector("textarea")
      const row = [...document.querySelectorAll(".gutter > div > div")].find(n => n.textContent === "11")
      const top = el.getBoundingClientRect().top + parseFloat(getComputedStyle(el).paddingTop)
      return row && Math.abs(row.getBoundingClientRect().top - top) < 1
    }, undefined, { timeout: 3000 })
    assert.ok(await ta.evaluate(el => el.scrollLeft > 0 && el.scrollWidth > el.clientWidth))
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    await ta.fill("const answer = 42\n".repeat(50))
    await ta.evaluate(el => {
      el.setSelectionRange(el.value.length, el.value.length)
      el.scrollTop = el.scrollHeight
    })
    await ta.press("Enter")
    assert.ok(await ta.evaluate(el =>
      el.scrollHeight - el.scrollTop - el.clientHeight < parseFloat(getComputedStyle(el).lineHeight),
    ), "Enter should keep the new line in view")
    await ctx.close()
    console.log("ok   browser test 18: code input, keyboard exit, cursor position and mobile gutter")
  }

  // ── Indent only the selected prefixes while another collaborator changes the code ──
  {
    const id = "browser-code-indent"
    const a = await browser.newPage()
    const b = await browser.newPage()
    await Promise.all([a.goto(basicUrl + "#" + id), b.goto(basicUrl + "#" + id)])
    await a.waitForFunction(() => document.body.innerText.includes("2 peers"))
    const ta = a.locator("textarea")
    const tb = b.locator("textarea")
    const seed = "f()\ng(😀)\nh()"
    const waitText = (page, value) => page.waitForFunction(
      expected => document.querySelector("textarea")?.value === expected, value, { timeout: 5000 },
    )
    await ta.fill(seed)
    await waitText(b, seed)
    server.pauseOps(id)
    await ta.evaluate(el => el.setSelectionRange(0, el.value.indexOf("h"), "backward"))
    await ta.press("Tab")
    assert.equal(await ta.inputValue(), "  f()\n  g(😀)\nh()")
    assert.equal(await ta.evaluate(el => el.selectionDirection), "backward")
    await tb.focus()
    await tb.evaluate(el => el.setSelectionRange(6, 6))
    await b.keyboard.insertText("x")
    await server.resumeOps(id)

    const indented = "  f()\n  g(x😀)\nh()"
    const original = "f()\ng(x😀)\nh()"
    await Promise.all([waitText(a, indented), waitText(b, indented)])
    const mod = process.platform === "darwin" ? "Meta" : "Control"
    await ta.press(mod + "+z")
    await Promise.all([waitText(a, original), waitText(b, original)])
    await ta.press(mod + "+Shift+z")
    await Promise.all([waitText(a, indented), waitText(b, indented)])
    await ta.evaluate(el => el.setSelectionRange(0, el.value.indexOf("h")))
    await ta.press("Shift+Tab")
    await Promise.all([waitText(a, original), waitText(b, original)])
    await a.close()
    await b.close()
    console.log("ok   browser test 19: one-step block indent, undo, redo and outdent keep concurrent code")
  }

  // ── History compares lines and restoration is a normal undoable edit ──
  {
    const page = await browser.newPage()
    await page.goto(basicUrl + "#browser-code-diff")
    await page.locator(".dot.online").waitFor()
    const ta = page.locator("textarea")
    await ta.fill("function double(x) {\n  return x * 2\n}\n")
    await page.getByRole("button", { name: "Diff" }).click()
    await page.getByRole("button", { name: "Step A forward one line or edit" }).click()
    assert.equal(await page.locator(".diff-equal > span:last-child").textContent(), "function double(x) {\n")
    assert.equal(await page.locator(".diff-add > span:last-child").textContent(), "  return x * 2\n}\n")
    assert.equal(await page.locator(".changes .added").innerText(), "+2")
    await page.setViewportSize({ width: 360, height: 680 })
    await page.getByRole("button", { name: "Switch to dark mode" }).click()
    assert.equal(await page.locator("html").getAttribute("data-theme"), "dark")
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    await page.getByRole("button", { name: "Restore A" }).click()
    assert.equal(await ta.inputValue(), "function double(x) {\n")
    await ta.press(process.platform === "darwin" ? "Meta+z" : "Control+z")
    assert.equal(await ta.inputValue(), "function double(x) {\n  return x * 2\n}\n")
    await page.close()
    console.log("ok   browser test 20: line diff, step, restore and undo")
  }
} finally {
  await browser.close()
  await new Promise((res) => server.wss.close(res))
  await new Promise((res) => server.httpServer.close(res))
}
