/**
 * Real Headless Chromium (Playwright) E2E Test Suite for `cocount-lemmascript`.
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
import { WebSocketServer } from "ws"
import { SyncRoom, parseClientMessage } from "fugue-lemmascript"
import { COCOUNT_ROOM_OPTIONS, sanitizeRoomId } from "../shared/protocol.ts"

const DIST_DIR = resolve("dist")
if (!existsSync(join(DIST_DIR, "index.html"))) {
  throw new Error("Run `npm run build` before `npm run test:browser`")
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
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
  let sidSeq = 0

  function getRoom(roomId) {
    let room = rooms.get(roomId)
    if (!room) {
      room = new SyncRoom({ roomId, ...COCOUNT_ROOM_OPTIONS })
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

      ws.on("message", async (data) => {
        let raw
        try {
          raw = JSON.parse(String(data))
        } catch {
          return
        }
        const msg = parseClientMessage(raw, { maxOps: COCOUNT_ROOM_OPTIONS.maxOpsPerMessage })
        if (!msg) return

        if (msg.type === "hello") {
          const r = room.handleHello(sid, msg)
          if (r.ok) {
            ws.send(JSON.stringify(r.welcome))
            ws.send(JSON.stringify({ type: "peers", peers: set.size }))
          } else {
            ws.close(1011, r.reason)
          }
        } else if (msg.type === "ops") {
          const r = await room.handleOpsAsync(sid, msg.ops, async () => {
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
  }
}

const server = startTestServer()
await new Promise((res) => server.httpServer.listen(0, "127.0.0.1", res))
const port = server.httpServer.address().port
const baseUrl = `http://127.0.0.1:${port}`

const executablePath = findChromeExecutable()
const browser = await chromium.launch({
  headless: true,
  ...(executablePath ? { executablePath } : {}),
})

try {
  // ── Test 1: Two real browsers typing concurrently at both ends (protects flushSync!) ──
  {
    const roomId = "browser-two-typists"
    const ctxA = await browser.newContext()
    const ctxB = await browser.newContext()
    const pageA = await ctxA.newPage()
    const pageB = await ctxB.newPage()

    await pageA.goto(`${baseUrl}/#${roomId}`)
    await pageB.goto(`${baseUrl}/#${roomId}`)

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

    await pageA.goto(`${baseUrl}/#${roomId}`)
    await pageB.goto(`${baseUrl}/#${roomId}`)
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

    await pageA.goto(`${baseUrl}/#${roomId}`)
    await pageB.goto(`${baseUrl}/#${roomId}`)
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
    await page.goto(`${baseUrl}/#${roomId}`)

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
    await page.goto(`${baseUrl}/#${roomId}`)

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
} finally {
  await browser.close()
  await new Promise((res) => server.wss.close(res))
  await new Promise((res) => server.httpServer.close(res))
}
