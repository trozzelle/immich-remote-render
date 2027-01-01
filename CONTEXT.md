# `immich-remote-render` Domain Context

Host-independent Node ESM preload plugin and companion Docker renderer service for offloading heavy media jobs (`videoConversion`, `thumbnailGeneration`, `editor`, `metadataExtraction`) from stock `ghcr.io/immich-app/immich-server` containers to remote LAN hardware.

## Canonical Language

**`immich-server`**:
The stock upstream `ghcr.io/immich-app/immich-server` container running Immich's API and microservices workers. The plugin attaches strictly to this container without forking its image or assuming a host OS.
_Avoid_: NAS container, host server, forked Immich

**`immich-remote-renderer`**:
The companion Docker service layered onto `ghcr.io/immich-app/immich-server:${IMMICH_VERSION}` that exposes an authenticated HTTP API and executes media work using Immich's own compiled `MediaRepository`, `MetadataRepository`, and `StorageCore`.
_Avoid_: worker node, microservices clone, proxy server

**ESM Preload Plugin (`packages/plugin`)**:
The self-contained Node ESM bundle (`register.mjs`, `loader.mjs`, `runtime-hook.mjs`) loaded into `immich-server` via `NODE_OPTIONS=--import`. Uses `module.register()` to wrap Immich's media, metadata, and storage repository methods.
_Avoid_: Extism plugin, WASM plugin, monkeypatch script

**Startup Contract Self-Check**:
The boot-time check in `packages/plugin` that validates all expected prototype methods on Immich's `MediaRepository`, `MetadataRepository`, and `StorageCore` before patching, failing safe to unmodified local execution if an upstream Immich upgrade drifts the seam.
_Avoid_: version check only, crash guard

**Hybrid Transport**:
The unified file-transfer layer that streams inputs and outputs over LAN HTTP by default (zero NFS/SMB mounts required) and automatically uses zero-copy local reads (plus opt-in direct atomic writes) when `IMMICH_REMOTE_RENDER_PATH_MAPPINGS` matches a file inside the renderer's `RENDERER_ALLOWED_ROOTS`.
_Avoid_: NFS-only mode, file uploader

**Image Session (`RemoteBitmap` + `SessionRegistry`)**:
A stateful remote decoding handle opened by `decodeImage()` (`POST /v1/image/sessions`) and pinned to one renderer URL so concurrent `generateThumbhash()` and `generateThumbnail()` calls reuse the decoded native `@immich/native-core` `Bitmap` without transferring raw pixel buffers across the network, closed via `[Symbol.dispose]()` or idle TTL expiry.
_Avoid_: bitmap cache, pixel stream

**Offline Policy (`wait` | `fallback` | `local`)**:
Per-job-domain (`video`, `thumbnail`, `metadata`) routing behavior when no healthy renderer is available: `wait` parks with zero host CPU until recovery, `fallback` runs the original local Immich method in-process, and `local` disables remote offloading for that domain.
_Avoid_: retry mode, failover switch

**`MediaExecutor`**:
The narrow interface inside `packages/renderer` wrapping all 13 remote media/metadata operations plus `getVideoInterfaces()` and `teardown()`, implemented in production by `ImmichRuntimeAdapter` (importing stock Immich `dist/`) and in unit/integration tests by deterministic in-memory/fixture executors.
_Avoid_: ffmpeg wrapper, handler helper
