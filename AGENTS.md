# Mega Viewer agent guide

This file is the canonical operational guide for coding agents, independent of provider,
model, or harness. Read `README.md` for the product overview and normal setup.

## Launching

- Use `npm run dev` for development with hot reload.
- Use `npm run start` for the compiled preview.
- Do not invoke `electron`, `electron-vite`, or `node out/main/index.js` directly.
  Editor-integrated terminals can set `ELECTRON_RUN_AS_NODE=1`; `scripts/launch.mjs`
  deliberately removes it.
- The app opens a GUI window. Launch it in the background and verify that the process stays
  alive instead of waiting for the command to return.

### How the user launches (desktop shortcut)

The user runs the app from a **`Mega Viewer` desktop shortcut**, not from a terminal. That
shortcut runs `scripts/desktop-launch.mjs` (also exposed as `npm run app`), which:

1. Recompiles the current source with `electron-vite build` (~1s), then
2. Spawns Electron detached and exits.

Because it rebuilds on every launch, **the shortcut always runs the latest committed or
working-tree source**. There is no separate step to "push" a change to the user's app — the
next double-click picks it up automatically. Do not remove or rename this script or the
`app` npm script without updating the desktop shortcut.

## Verification

```sh
npm run typecheck
npm run build
```

Run both before handing off a code change. `npm run start` reflects the compiled output only
after a successful build.

## Packaging

- `npm run dist:win` produces the NSIS installer and portable executable in `dist/`.
- `signAndEditExecutable: false` in `package.json` is intentional. It avoids the Windows
  code-signing helper extraction failure; do not change it unless code signing is configured.

## Definition of done for feature work

The user launches via the `Mega Viewer` desktop shortcut, which rebuilds from source on every
launch (see "How the user launches"). So for the user's own use, **feature work is done once
the code is correct and `npm run typecheck` / `npm run build` pass** — the next double-click
compiles and runs the change. There is no per-change repackaging obligation.

Packaging (`npm run ship`) is only for producing a **standalone, shareable `.exe`** — i.e.
handing a build to someone who does not have this repo checked out. Do it when the user asks
for a distributable, not after every edit. When you do:

1. Bump the patch version in `package.json` (so builds are distinguishable).
2. Run `npm run ship` (typecheck + build + package) and confirm it exits 0.
3. Confirm `dist/Mega Viewer Setup <version>.exe` and `dist/Mega Viewer <version>.exe` exist
   with fresh timestamps.
4. User settings (MEGA session, tags, layouts, lanes) live in `%APPDATA%` and survive updates
   and reinstalls.

## Layout

- `src/main/` - MEGA API client, authentication, media proxy, IPC handlers, and JSON stores.
- `src/preload/` - context bridge API.
- `src/renderer/` - React UI; the Zustand store lives in `state/store.ts`.
- `src/shared/types.ts` - IPC and data types shared across processes.
- `scripts/` - supported launch and automation entry points.
- `out/` and `dist/` - generated output; do not edit or commit them.

## Cross-agent continuity

Keep durable product and architecture knowledge in `README.md` or standard project docs.
Harness-specific instruction files should only point here and must not become a second,
divergent source of truth.
