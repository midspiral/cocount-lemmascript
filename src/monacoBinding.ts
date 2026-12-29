import { planTextEdit, type CursorAnchor, type TextEditHint } from "fugue-lemmascript"
import { editor, KeyCode, KeyMod, Range, Selection, SelectionDirection } from "monaco-editor"
import type { RoomClient } from "./sync"

type Session = Pick<RoomClient, "doc" | "applyChanges" | "applyTextEdit" | "undo" | "redo" | "setComposing">

/** One Monaco model per session. All changes to the shared document go through Fugue. */
export function bindMonaco(view: editor.IStandaloneCodeEditor, room: Session, onCaret: (offset: number) => void) {
  const model = view.getModel()!
  model.setEOL(editor.EndOfLineSequence.LF)
  let updating = false
  let composing: TextEditHint | null = null
  let selections: { start: CursorAnchor; end: CursorAnchor; backward: boolean }[] = []

  function beforeRemoteApply() {
    const doc = room.doc
    selections = (view.getSelections() ?? []).map(s => ({
      start: doc.createAnchor(doc.utf16ToOffset(model.getOffsetAt(s.getStartPosition())), s.isEmpty() ? "right" : "left"),
      end: doc.createAnchor(doc.utf16ToOffset(model.getOffsetAt(s.getEndPosition())), "right"),
      backward: s.getDirection() === SelectionDirection.RTL,
    }))
  }

  function position(anchor: CursorAnchor) {
    return model.getPositionAt(room.doc.offsetToUtf16(room.doc.resolveAnchor(anchor)))
  }

  // Fugue 0.3 reports the merged document, not a list of changed ranges. Patch the
  // differing span only. An editor event raised by this patch must never go back out.
  function refresh() {
    const patch = planTextEdit(model.getValue(), room.doc.toString())
    if (!patch) return
    updating = true
    try {
      const start = model.getPositionAt(patch.utf16Start)
      const end = model.getPositionAt(patch.utf16End)
      model.applyEdits([{ range: Range.fromPositions(start, end), text: patch.insertText }])
    } finally {
      updating = false
    }
  }

  function afterRemoteApply(changed: boolean) {
    if (changed) {
      refresh()
      if (selections.length) {
        view.setSelections(selections.map(s => {
          const start = position(s.start)
          const end = position(s.end)
          if (end.isBefore(start)) return Selection.fromPositions(start)
          return s.backward ? Selection.fromPositions(end, start) : Selection.fromPositions(start, end)
        }))
      }
    }
    selections = []
  }

  function history(kind: "undo" | "redo") {
    if (composing) return
    const { caretAnchor } = room[kind]()
    refresh()
    if (caretAnchor) {
      const caret = position(caretAnchor)
      view.setPosition(caret)
      view.revealPositionInCenterIfOutsideViewport(caret)
    }
  }

  const listeners = [
    model.onDidChangeContent(event => {
      if (updating || composing) return
      if (event.isEolChange) {
        if (model.getEOL() !== "\n") model.setEOL(editor.EndOfLineSequence.LF)
        return
      }
      // Menu and accessibility commands may bypass our keyboard bindings.
      if (event.isUndoing || event.isRedoing) {
        history(event.isUndoing ? "undo" : "redo")
        return
      }
      // Monaco reports offsets in descending order. The session expects ascending
      // pre-edit UTF-16 ranges and groups them into a single local undo step.
      const changes = event.changes.map(({ rangeOffset, rangeLength, text }) => ({
        from: rangeOffset, to: rangeOffset + rangeLength, insert: text,
      })).reverse()
      room.applyChanges(changes)
    }),
    view.onDidChangeCursorPosition(({ position }) => onCaret(model.getOffsetAt(position))),
    view.onDidCompositionStart(() => {
      const selection = view.getSelection()!
      composing = {
        prevSelectionStart: model.getOffsetAt(selection.getStartPosition()),
        prevSelectionEnd: model.getOffsetAt(selection.getEndPosition()),
        inputType: "insertFromComposition",
      }
      room.setComposing(true)
    }),
    view.onDidCompositionEnd(() => {
      if (!composing) return
      room.applyTextEdit(model.getValue(), composing)
      composing = null
      room.setComposing(false)
    }),
    view.addAction({
      id: "cocode.undo", label: "Undo my edit", precondition: "editorTextFocus",
      keybindings: [KeyMod.CtrlCmd | KeyCode.KeyZ],
      run: () => history("undo"),
    }),
    view.addAction({
      id: "cocode.redo", label: "Redo my edit", precondition: "editorTextFocus",
      keybindings: [KeyMod.CtrlCmd | KeyMod.Shift | KeyCode.KeyZ, KeyMod.CtrlCmd | KeyCode.KeyY],
      run: () => history("redo"),
    }),
  ]

  refresh()
  view.setPosition({ lineNumber: 1, column: 1 })
  return {
    beforeRemoteApply,
    afterRemoteApply,
    refresh,
    dispose() {
      for (const listener of listeners) listener.dispose()
      if (composing) room.setComposing(false)
    },
  }
}
