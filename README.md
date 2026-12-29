# cocode

A minimal collaborative code editor built with a native monospace textarea and [Fugue](https://github.com/midspiral/fugue-lemmascript). Each room holds one plain-text document. Open a room and use **Copy link** to invite someone. Anyone with the link can read and edit the document and its history.

## Editing

- Line numbers follow vertical scrolling. Long lines scroll horizontally. The footer shows the active line and column, starting at one.
- **Tab** inserts two spaces or indents selected lines. **Shift+Tab** removes up to two leading spaces or one tab. A selection that ends at the start of a line leaves that line alone.
- **Enter** copies the current indentation and adds one level after `{`, `[` or `(`. Spelling correction and automatic capitalization are disabled.
- **Escape** followed by **Tab** or **Shift+Tab** moves keyboard focus out of the editor.
- **Cmd/Ctrl+Z** undoes your last edit. **Cmd/Ctrl+Shift+Z** redoes it. Block indentation changes only the leading whitespace and takes one undo step.
- **Diff** compares two points in the room's operation history. Drag A or B, use the arrow keys for individual operations, or step by line and edit boundaries. **Restore A** applies that revision as a new shared edit. **Done** closes the comparison.

The editor displays code as plain text. It does not run code or load a syntax highlighter.

## Local development

Use Node.js 24 and install dependencies with `npm ci`. Start the local Worker and frontend in separate terminals.

```sh
npm run dev:worker
```

```sh
npm run dev
```

Vite proxies `/api` to the Worker on port 8787. For a single-process preview, run `npm run build` and then `npm run dev:worker` to serve the built assets directly.

## Collaboration

[Fugue v0.3.0](https://github.com/midspiral/fugue-lemmascript/tree/v0.3.0) merges edits. The client saves compressed snapshots in localStorage under `cocode:v3:room:*`. Tabs on the same origin also sync through `BroadcastChannel`, so they can exchange edits while the Worker is unreachable. The client retries the WebSocket connection and sends missing operations on reconnect.

The client anchors the active selection before integrating remote edits and defers incoming changes during IME composition. A storage warning indicates when local caching fails. Rejected edits with recoverable text can be copied from the warning banner.

The Cloudflare Worker uses one SQLite Durable Object per room. The `cocode-lemmascript` Worker, `CocodeRoom` class, local snapshots and tab channels are separate from cocount. Existing cocount rooms stay with their original deployment.

## Verification

```sh
npm run verify:all
```

This typechecks the frontend and Worker, builds the frontend, runs unit and sync tests, exercises the app in headless Chromium, and checks the Worker with a Wrangler dry run. The browser suite uses a local Chrome or Chromium installation. Set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` or run `npx playwright-core install chromium` if needed.

The formal proofs in Fugue cover its CRDT core. The editor, command grouping, line diff, networking, and Worker integration are tested application code.

## Layout

- `src/App.tsx` and `src/LineNumbers.tsx` render the editor, cursor position and history controls.
- `src/editor.ts` computes text changes and selection positions for editing commands.
- `src/history.ts` replays causal prefixes of the operation log and compares complete lines.
- `src/sync.ts` connects Fugue to the editor, browser storage, other tabs and the Worker.
- `shared/protocol.ts` defines room identifiers and message limits.
- `worker/index.ts` and `worker/storage.ts` handle WebSocket sessions and durable storage.

## Deployment

With a configured Cloudflare account, `npm run deploy` builds and publishes the Worker and static assets specified in `wrangler.jsonc`.
