# Local patches on top of upstream ws-scrcpy-web v0.5.13

These are the only source changes we carry versus upstream. They are applied
by `scripts/setup.mjs` (`applyEnginePatches`), which is idempotent: an
already-patched file is detected and skipped, a drifted anchor fails loudly.

Upstream itself is unmodified apart from these.

| # | Patch set | Files | Purpose |
| --- | --- | --- | --- |
| 1 | Loopback bind | `src/server/services/HttpServer.ts` | HTTP/WS server listens on `127.0.0.1` only (the app is local-only). |
| 2 | Wheel scroll scale | `src/app/interactionHandler/FeaturedInteractionHandler.ts` | One wheel tick scrolls `window.__wheelScrollScale` times the engine default. |
| 3 | Keyboard focus handoff | `src/app/googDevice/KeyInputHandler.ts` | While a text field has focus, keys stay in the browser instead of being forwarded to the phone. |
| 4 | UHID keyboard focus | `src/app/googDevice/UhidKeyboardHandler.ts` | Same focus handoff for UHID `KeyDown`/`KeyUp`. |
| 5 | Audio worklet fallback | `src/app/audio/AudioPlayer.ts` | Keep playing when the AudioWorklet is still loading or cannot load (ScriptProcessor fallback). |
| 6 | Audio volume on the public handle | `src/app/googDevice/client/StreamClientScrcpy.ts`, `src/app/public/types.ts`, `src/app/public/startStream.ts` | `setAudioVolume()` on the `startStream()` handle so the page can mute/adjust each stream. |
| 7 | Resize/rotation on the public handle | same three files | `onResize` callback so the page can react to device rotation. |
| 8 | macOS arm64 bootstrap | `scripts/fetch-node.mjs`, `src/server/DependencyDefinitions.ts`, `src/server/NodePtyResolver.ts` | Node download URL, adb archive and node-pty prebuild resolution for darwin-arm64 (Intel Mac unsupported upstream). |

When upgrading upstream, compare against this table to see which patches
merged upstream and can be dropped.
