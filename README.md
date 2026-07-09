# Mega Viewer

A multi-pane media viewer for [mega.nz](https://mega.nz) cloud storage. Log in to your MEGA account, browse your file tree, and open images/videos in freely arrangeable panes on an infinite canvas — with tags, presets, A/B video looping, and play-all.

Built with **Electron + React + TypeScript**, bundled by [electron-vite](https://electron-vite.org/).

## Quick start

```sh
npm install
npm run dev        # launch in development mode (hot reload)
```

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Run the app in dev mode with hot reload |
| `npm run start` | Build-preview: run the app from the compiled `out/` bundle |
| `npm run build` | Compile main/preload/renderer into `out/` |
| `npm run typecheck` | Type-check both the Node (main/preload) and web (renderer) code |
| `npm run dist:win` | Build a Windows NSIS installer into `dist/` |

## Important: how launching works (read this before "fixing" it)

`dev` and `start` deliberately go through `scripts/launch.mjs` instead of calling `electron-vite` directly. Some environments — notably agents and terminals running **inside VS Code or any Electron host** — export `ELECTRON_RUN_AS_NODE=1` globally. When that variable is set, Electron starts as plain Node.js and the app window never opens, with confusing errors. `launch.mjs` **deletes** that variable (setting it to empty is not enough) and then spawns the real command.

So:

- Always launch via the npm scripts (`npm run dev` / `npm run start`), never by invoking `electron` or `electron-vite` directly.
- If the app fails to launch from an editor-integrated terminal, this variable is the first thing to check.

## Project layout

```
src/
  main/       Electron main process: MEGA client, auth, streaming proxy,
              IPC, persisted stores (layout, tags, durations), logging
  preload/    Context-bridge API exposed to the renderer
  renderer/   React UI: file tree, workspace canvas, media panes,
              video controls, presets, login screen
  shared/     Types shared between main and renderer
scripts/      launch.mjs — env-sanitizing launcher (see above)
out/          Compiled output (generated; not committed)
dist/         Packaged installers (generated; not committed)
```

## Requirements

- Node.js 20+ (developed on Node 26)
- Windows is the primary target (`dist:win`); dev mode also works on macOS/Linux
