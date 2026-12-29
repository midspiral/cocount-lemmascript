import assert from "node:assert/strict"

const mod = process.platform === "darwin" ? "Meta" : "Control"
const timeout = 6000

async function waitText(page, text) {
  await page.waitForFunction(value => document.querySelector(".textarea")?.value === value, text, { timeout })
}

async function waitMonaco(page, text) {
  await page.waitForFunction(value => {
    const lines = [...document.querySelectorAll(".monaco-host .view-line")]
    // Monaco reuses line elements, so DOM order can differ from screen order.
    lines.sort((a, b) => a.offsetTop - b.offsetTop)
    return lines.map(line => line.textContent.replaceAll("\u00a0", " ")).join("\n") === value
  }, text, { timeout })
}

export async function testMonaco(browser, baseUrl) {
  const a = await browser.newPage()
  const b = await browser.newPage({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 740 } })
  const errors = []
  a.on("pageerror", error => errors.push(error.message))
  const url = baseUrl + "/#monaco-mixed-" + Date.now()
  await Promise.all([a.goto(url), b.goto(url)])
  const mode = a.getByRole("combobox", { name: "Language" })
  const input = a.locator(".monaco-host textarea.inputarea")
  const peer = b.locator(".textarea")
  await mode.waitFor({ timeout })
  await a.waitForFunction(() => document.body.innerText.includes("2 peers"))
  assert.equal(await mode.inputValue(), "plaintext")
  await input.focus()
  await a.keyboard.insertText("let x = 10")
  await waitText(b, "let x = 10")
  await mode.selectOption("typescript")
  await a.waitForFunction(() => {
    const tokens = document.querySelectorAll(".monaco-host .view-line span span")
    return new Set([...tokens].map(span => getComputedStyle(span).color)).size > 1
  }, undefined, { timeout })
  assert.equal(await peer.inputValue(), "let x = 10")
  await input.focus()
  await a.keyboard.press("End")
  await a.keyboard.type("0")
  await waitText(b, "let x = 100")
  await a.keyboard.press("ArrowLeft")
  await peer.evaluate(el => { el.focus(); el.setSelectionRange(0, 0) })
  await b.keyboard.insertText("// hello\n")
  await waitMonaco(a, "// hello\nlet x = 100")
  await a.keyboard.type("1")
  await waitText(b, "// hello\nlet x = 1010")
  await a.keyboard.press(mod + "+z")
  await waitText(b, "// hello\nlet x = 100")
  await a.keyboard.press(mod + "+z")
  await waitText(b, "// hello\nlet x = 10")
  await a.keyboard.press(mod + "+Shift+z")
  await waitText(b, "// hello\nlet x = 100")
  await a.keyboard.press(mod + "+a")
  await a.keyboard.press("Tab")
  await waitText(b, "  // hello\n  let x = 100")
  await a.keyboard.press(mod + "+z")
  await waitText(b, "// hello\nlet x = 100")
  await a.getByRole("button", { name: "Switch to dark mode" }).click()
  await a.locator(".monaco-editor.vs-dark").waitFor({ timeout })
  await a.reload()
  await waitMonaco(a, "// hello\nlet x = 100")
  assert.equal(await mode.inputValue(), "typescript")
  await a.getByRole("button", { name: "New room" }).click()
  await a.waitForFunction(() => document.querySelector(".language-picker")?.value === "plaintext")
  await input.focus()
  await a.keyboard.insertText("another room")
  await waitMonaco(a, "another room")
  await a.goBack()
  await waitMonaco(a, "// hello\nlet x = 100")
  assert.equal(await mode.inputValue(), "typescript")
  await a.getByRole("button", { name: "Diff" }).click()
  await a.getByRole("button", { name: "Restore A" }).click()
  await waitText(b, "")
  await input.focus()
  await a.keyboard.press(mod + "+z")
  await waitText(b, "// hello\nlet x = 100")
  await waitMonaco(a, "// hello\nlet x = 100")
  assert.deepEqual(errors, [])
  await Promise.all([a.close(), b.close()])
  console.log("ok   Monaco: plain text, syntax, theme, per-room language, touch peer, anchored caret, undo and restore")
  await testComposition(browser, baseUrl)
}

async function testComposition(browser, baseUrl) {
  const a = await browser.newPage()
  const b = await browser.newPage()
  const url = baseUrl + "/#monaco-ime-" + Date.now()
  await Promise.all([a.goto(url), b.goto(url)])
  await a.waitForFunction(() => document.body.innerText.includes("2 peers"))
  await b.locator(".language-picker").selectOption("python")
  assert.equal(await a.locator(".language-picker").inputValue(), "plaintext")
  const input = ".monaco-host textarea.inputarea"
  await a.locator(input).focus()
  const cdp = await a.context().newCDPSession(a)
  await cdp.send("Input.imeSetComposition", { text: "ni", selectionStart: 2, selectionEnd: 2 })
  await waitMonaco(a, "ni")
  await b.locator(input).focus()
  await b.keyboard.insertText("🐈")
  await waitMonaco(b, "🐈")
  await b.locator(".dot.online").waitFor({ timeout })
  await waitMonaco(a, "ni")
  await cdp.send("Input.insertText", { text: "你好" })
  await a.waitForFunction(() => document.querySelector(".monaco-host .view-line")?.textContent.includes("🐈"), undefined, { timeout })
  const result = await a.locator(".monaco-host .view-line").textContent()
  assert.ok(result === "🐈你好" || result === "你好🐈", result)
  await waitMonaco(b, result)
  await a.keyboard.press(mod + "+z")
  await waitMonaco(b, "🐈")
  await waitMonaco(a, "🐈")
  await Promise.all([a.close(), b.close()])
  console.log("ok   Monaco: independent languages, IME composition with a concurrent Unicode edit, local undo")
}
