/// <reference types="vite/client" />
import { editor, languages } from "monaco-editor"
import EditorWorker from "monaco-editor/editor/editor.worker.js?worker"
import CssWorker from "monaco-editor/language/css/css.worker.js?worker"
import HtmlWorker from "monaco-editor/language/html/html.worker.js?worker"
import JsonWorker from "monaco-editor/language/json/json.worker.js?worker"
import TsWorker from "monaco-editor/language/typescript/ts.worker.js?worker"
import type { RoomClient } from "./sync"
import { bindMonaco } from "./monacoBinding"

self.MonacoEnvironment = {
  getWorker(_id, label) {
    switch (label) {
      case "json": return new JsonWorker()
      case "css": case "scss": case "less": return new CssWorker()
      case "html": case "handlebars": case "razor": return new HtmlWorker()
      case "typescript": case "javascript": return new TsWorker()
      default: return new EditorWorker()
    }
  },
}

const registered = languages.getLanguages()

export const languageOptions = [
  { id: "plaintext", name: "Plain text" },
  ...registered
    .filter(language => language.id !== "plaintext")
    .map(({ id, aliases }) => ({ id, name: aliases?.[0] ?? id }))
    .sort((a, b) => a.name.localeCompare(b.name)),
]

/** Accept Monaco IDs, names and extension shortcuts such as ts or py. */
export function resolveLanguage(value: string | null): string | undefined {
  const key = value?.trim().toLowerCase()
  if (!key) return
  const extension = key.startsWith(".") ? key : "." + key
  return registered.find(lang => lang.id.toLowerCase() === key)?.id
    ?? registered.find(lang => lang.aliases?.some(alias => alias.toLowerCase() === key))?.id
    ?? registered.find(lang => lang.extensions?.some(ext => ext.toLowerCase() === extension))?.id
}

function editorTheme(theme: "light" | "dark") {
  const css = getComputedStyle(document.documentElement)
  const name = `cocode-${theme}`
  editor.defineTheme(name, {
    base: theme === "dark" ? "vs-dark" : "vs",
    inherit: true,
    rules: [],
    colors: {
      "editor.background": css.getPropertyValue("--surface").trim(),
      "editor.foreground": css.getPropertyValue("--text").trim(),
      "editorLineNumber.foreground": css.getPropertyValue("--muted").trim(),
      "editorLineNumber.activeForeground": css.getPropertyValue("--accent").trim(),
    },
  })
  return name
}

export function mountMonaco(
  host: HTMLElement,
  room: RoomClient,
  onCaret: (offset: number) => void,
  theme: "light" | "dark",
  language: string,
) {
  const view = editor.create(host, {
    value: "",
    language,
    ariaLabel: "Collaborative code editor",
    placeholder: "Type or paste code…",
    theme: editorTheme(theme),
    automaticLayout: true,
    tabSize: 2,
    insertSpaces: true,
    detectIndentation: false,
    fontFamily: getComputedStyle(host).fontFamily,
    fontSize: 16,
    lineHeight: 25,
    lineNumbersMinChars: 3,
    renderLineHighlight: "none",
    minimap: { enabled: false },
    scrollBeyondLastLine: false,
    padding: { top: 18, bottom: 18 },
    overviewRulerLanes: 0,
    hideCursorInOverviewRuler: true,
    stickyScroll: { enabled: false },
    editContext: false,
  })
  const binding = bindMonaco(view, room, onCaret)
  return {
    ...binding,
    setLanguage(id: string) { editor.setModelLanguage(view.getModel()!, id) },
    setTheme(theme: "light" | "dark") { editor.setTheme(editorTheme(theme)) },
    dispose() {
      binding.dispose()
      view.dispose()
    },
  }
}
