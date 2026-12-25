# `cocount-lemmascript`

An ultra-minimal, distraction-free **collaborative word & character counter** (inspired by [counter.reflective.ink](https://counter.reflective.ink/)) with a **two-point word-by-word history diff slider**, powered by [`fugue-lemmascript`](https://github.com/midspiral/fugue-lemmascript) and hosted on **Cloudflare Workers + SQLite Durable Objects**.

## Features

- **Distraction-free writing:** Pure canvas, monospace `<textarea>`, and one quiet serif stats pill (`Words`, `Characters`) — light mode by default with a subtle Light/Dark toggle.
- **Zero-account live & async collaboration:** Share the `#room-id` URL to edit together live. Each new room gets a 128-bit random slug and is backed by a hibernatable Cloudflare SQLite Durable Object (`SyncRoom` from `fugue-lemmascript`) storing one SQLite row per persisted op batch (no `AUTOINCREMENT`, avoiding both single-key size limits and per-op write amplification), while seamlessly reading legacy row-per-op (`fugue_ops`) and KV (`fugue_doc_v1`) rooms.
- **Local-first & offline-tolerant:** Uses `fugue-lemmascript`'s `SyncClient` (immutable 52-bit CSPRNG replica IDs, required `roomId`, selection-aware `applyTextEdit`, DVV delta sync, ack-paced chunking, exponential reconnect backoff, `1011` save-failure recovery, and copyable rejected-text recovery), persists per room in `localStorage` (showing a dismissible warning if browser storage is full — note that the server cap is provisionally `250,000` nodes while browser `localStorage` typically hits its ~5 MB quota around ~40,000 characters), and syncs offline across local browser tabs via `BroadcastChannel` (forwarding unconfirmed peer ops in causal order once any tab is online).
- **Cursor preservation, IME safety & local undo:** Uses `fugue-lemmascript`'s Dafny-verified tombstone-safe `CursorAnchor`s with synchronous `flushSync` DOM updates on remote edits, defers remote edits while an IME composition (`compositionstart`/`compositionend`) is active so CJK/mobile input never corrupts, and intercepts `Cmd/Ctrl+Z` / `Cmd/Ctrl+Shift+Z` for atomic single-press local undo/redo (including replaced selections).
- **Word-by-word History Diff Slider (`Diff`):** Replays causal prefixes of `FugueDoc.getOpLog()` through the verified Fugue core, letting you drag any two points (`A` ↔ `B`) to inspect inline word-by-word additions/deletions, live word/character deltas, and optionally restore point `A`.
- **Optional word target:** Click `Words: N` in the bottom pill to set or clear a word limit (e.g., `250`).

## Verification Scope

- **Formally proved in Dafny (`fugue-lemmascript`):** The core Fugue CRDT tree, Strong List Specification, forward/backward non-interleaving, iterative runtime refinement, tombstone-safe anchors, causal batch validation, DVV delta convergence, and bounded undo proofs in [`fugue-lemmascript/src/fugue.ts`](https://github.com/midspiral/fugue-lemmascript) (**15,292 VCs, 0 errors, 0 axioms**).
- **Exhaustively TLC-verified protocol (`fugue-lemmascript`):** `SyncClient` ↔ `SyncRoom` (`9,857,658` reachable states, 9 invariants, 9/9 mutants, 10,000 MBT steps).
- **Tested (not formally proved):** `FugueDoc`'s TypeScript shell (`src/doc.ts`) and this `cocount-lemmascript` application (`CocountRoom` SQLite Durable Object, `RoomClient` WebSocket/BroadcastChannel/IME/localStorage bridge, `OpTimeline`, word diff, and React UI) are verified by unit/sync tests (`npm test`) and real headless Chromium Playwright tests (`npm run test:browser`, covering concurrent two-person typing, IME composition mid-remote-edit, `1011` save-failure recovery, and storage-banner dismissal).

## Local Development

```sh
npm install
npm run verify:all    # typecheck (client + worker), Vite build, unit tests, Chromium Playwright tests, worker dry-run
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
shared/protocol.ts      Cocount server/tab protocol + room ID helpers (delegating op/sync parsing to fugue-lemmascript)
worker/index.ts         Cloudflare Worker (ASSETS + /api/room/:id/ws) + CocountRoom Durable Object (SyncRoom + batch SQLite)
src/counter.ts          Word/character counts, word-by-word LCS diff, & FugueOp history replay
src/sync.ts             Local-first RoomClient (SyncClient + IME deferral + localStorage + BroadcastChannel + WebSocket)
src/App.tsx             Minimal counter UI, flushSync CursorAnchor preservation, IME hooks, Cmd+Z undo, & Diff slider
test/cocount.test.ts    Unit & sync tests (counts, word diff, history replay, SyncRoom persistence/1011, IME, quota banner)
test/browser.spec.mjs   Real headless Chromium Playwright suite (2-person typing, IME mid-remote-edit, 1011 reconnect, quota UI)
wrangler.jsonc          Cloudflare Workers + Static Assets + SQLite Durable Object config
```
