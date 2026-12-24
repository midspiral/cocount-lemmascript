# `cocount-lemmascript`

An ultra-minimal, distraction-free **collaborative word & character counter** (inspired by [counter.reflective.ink](https://counter.reflective.ink/)) with a **two-point word-by-word history diff slider**, powered by the Dafny-verified [`fugue-lemmascript`](https://github.com/midspiral/fugue-lemmascript) text CRDT and hosted on **Cloudflare Workers + SQLite Durable Objects**.

## Features

- **Distraction-free writing:** Pure canvas, monospace `<textarea>`, and one quiet serif stats pill (`Words`, `Characters`) — light mode by default with a subtle Light/Dark toggle.
- **Zero-account live & async collaboration:** Share the `#room-id` URL to edit together live. Each new room gets a 128-bit random slug and is backed by a hibernatable Cloudflare SQLite Durable Object storing ops as individual SQLite rows (avoiding single-key size limits) so collaborators can edit asynchronously even after you close your tab.
- **Local-first & offline-tolerant:** Persists per room in `localStorage` (warning cleanly if browser storage is full), syncs immediately across local browser tabs via `BroadcastChannel`, and reconciles offline edits via Dotted Version Vector (`exportDelta` / `applyDelta`) when reconnecting.
- **Cursor preservation & local undo:** Uses `fugue-lemmascript`'s Dafny-verified tombstone-safe `CursorAnchor`s with synchronous `flushSync` DOM updates on remote edits so concurrent typing never drops text or shifts carets, and intercepts `Cmd/Ctrl+Z` / `Cmd/Ctrl+Shift+Z` for atomic local-only collaborative undo/redo (including single-press undo of replaced selections).
- **Word-by-word History Diff Slider (`Diff`):** Replays causal prefixes of `FugueDoc.getOpLog()` through the verified Fugue core, letting you drag any two points (`A` ↔ `B`) to inspect inline word-by-word additions/deletions, live word/character deltas, and optionally restore point `A`.
- **Optional word target:** Click `Words: N` in the bottom pill to set or clear a word limit (e.g., `250`).

## Verification Scope

Only the core Fugue CRDT tree functions inside [`fugue-lemmascript/src/fugue.ts`](https://github.com/midspiral/fugue-lemmascript) (2,622 Dafny VCs, 0 axioms) are formally proved in Dafny. The stateful `FugueDoc` wrapper (`src/doc.ts`) and this `cocount-lemmascript` application (WebSocket/BroadcastChannel sync, SQLite `CocountRoom`, `RoomHub`, `OpTimeline`, word diff, and React UI) are **not** proved in Dafny — they are verified by unit tests, sync tests, and fuzzing.

## Local Development

```sh
npm install
npm run verify:all    # typecheck (client + worker), Vite build, and tests
```

Run the frontend + Cloudflare Worker locally in two terminals:

```sh
# Terminal 1: local Cloudflare Worker + Durable Object (port 8787)
npm run dev:worker

# Terminal 2: Vite frontend with /api WebSocket proxy
npm run dev
```

*(Even without `dev:worker` running, opening two browser tabs at the same `#room` URL syncs live via `BroadcastChannel` and persists offline in `localStorage`.)*

## Deploying to Cloudflare

`wrangler.jsonc` uses **Static Assets + SQLite-backed Durable Objects** (`new_sqlite_classes: ["CocountRoom"]`), which runs on the Cloudflare Workers Free plan:

```sh
npx wrangler login
npm run deploy        # builds dist/ and deploys Worker + Durable Object
```

Or connect `midspiral/cocount-lemmascript` directly in the Cloudflare Dashboard (**Workers & Pages → Create → Import a repository**) with build command `npm run build` and deploy command `npx wrangler deploy`.

## Layout

```text
shared/protocol.ts      WebSocket & BroadcastChannel message types + room ID helpers
shared/room_hub.ts      Pure room sync engine (DVV delta handshake + broadcast)
worker/index.ts         Cloudflare Worker (ASSETS + /api/room/:id/ws) + CocountRoom Durable Object
src/counter.ts          Word/character counts, word-by-word LCS diff, & FugueOp history replay
src/sync.ts             Local-first RoomClient (FugueDoc + localStorage + BroadcastChannel + WebSocket)
src/App.tsx             Minimal counter UI, CursorAnchor preservation, Cmd+Z undo, & Diff slider
test/cocount.test.ts    Unit & sync tests (counts, word diff, history replay, DO hibernation & reconnect)
wrangler.jsonc          Cloudflare Workers + Static Assets + SQLite Durable Object config
```
