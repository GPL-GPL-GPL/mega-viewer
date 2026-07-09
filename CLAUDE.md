# Mega Viewer — agent notes

Electron + React + TypeScript app built with electron-vite. See README.md for full details.

## Launching (the part agents get wrong)

- **Always** launch with `npm run dev` (dev/hot-reload) or `npm run start` (compiled preview).
- **Never** run `electron`, `electron-vite`, or `node out/main/index.js` directly. Editor-integrated terminals often have `ELECTRON_RUN_AS_NODE=1` set, which makes Electron run as plain Node and the window never opens. `scripts/launch.mjs` unsets it — that's why the npm scripts wrap it.
- The app opens a GUI window; run it in the background and check it stays alive rather than waiting for the command to return.

## Verifying changes

```sh
npm run typecheck   # both node and web tsconfigs
npm run build       # must succeed before `npm run start` reflects changes
```

## Layout

- `src/main/` — MEGA API client, auth, HTTP stream proxy for media, IPC handlers, JSON stores
- `src/preload/` — contextBridge API surface
- `src/renderer/` — React UI (zustand store in `state/store.ts`)
- `src/shared/types.ts` — IPC/data types shared across processes
- `out/` and `dist/` are generated; never edit or commit them
