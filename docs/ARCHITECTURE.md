# Architecture

`immich-remote-render` separates Immich's heavy media compute from the `immich-server` container without modifying the Immich image or exposing PostgreSQL or Redis across the LAN.

## System Topology

```text
immich-server (stock ghcr.io/immich-app/immich-server)
  ├── NODE_OPTIONS=--import /opt/immich-remote-render/register.mjs
  ├── ESM Preload Plugin (packages/plugin)
  │     ├── Activation & Dormancy Guard
  │     ├── Startup Contract Self-Check
  │     ├── HealthMonitor + Circuit Breaker + PolicyGate
  │     └── Hybrid Transport + RemoteBitmap Session Proxy
  │
  ▼ LAN HTTP(S) + Bearer API Key (optional NFS/SMB fast path)
  │
immich-remote-renderer (Docker layered on immich-server)
  ├── Constant-Time Bearer Auth + Redacted Logger
  ├── PathGuard (canonical realpath allowlists)
  ├── DomainSemaphore (video / thumbnail / metadata) + SessionRegistry
  └── ImmichRuntimeAdapter -> stock Immich MediaRepository / MetadataRepository / StorageCore
```

## Workspace Packages

1. **`@immich-remote-render/protocol` (`packages/protocol`):** Shared Zod schemas, wire protocol version (`PROTOCOL_VERSION = 1`), error taxonomy (`RendererUnavailableError`, `RendererBusyError`, `RendererAuthError`, `PathNotAccessibleError`, `MediaExecutionError`), secret redaction, and lossless `exiftool-vendored`/`Buffer` JSON codec.
2. **`@immich-remote-render/plugin` (`packages/plugin`):** Self-contained ESM preload bundle (`dist/plugin/{register,loader,runtime-hook}.mjs`). Intercepts `MediaRepository`, `MetadataRepository`, and `StorageCore` in-process via Node's `module.register()`.
3. **`@immich-remote-render/renderer` (`packages/renderer`):** Self-contained HTTP server bundle (`dist/renderer/server.mjs`) layered onto stock `ghcr.io/immich-app/immich-server:${IMMICH_VERSION}`. Imports Immich's compiled repositories directly at runtime for exact `@immich/native-core`, `ffmpeg`, `ffprobe`, `thumbhash`, and `exiftool-vendored` parity.

## Interception Seam

| Immich Module | Hooked Methods | Domain |
|---|---|---|
| `repositories/media.repository.js` | `transcode`, `getVideoFrame` | `video` |
| `repositories/media.repository.js` | `decodeImage`, `generateThumbnail`, `generateThumbhash`, `getImageMetadata`, `writeExif`, `copyTagGroup` | `thumbnail` |
| `repositories/media.repository.js` | `probe`, `probePackets`, `getEmbeddedImages` | `metadata` |
| `repositories/metadata.repository.js` | `readTags`, `extractBinaryTag` (`writeTags` remains local) | `metadata` |
| `cores/storage.core.js` | `getVideoInterfaces` | `video` |

## Failure & Recovery Guarantees

- **Startup Contract Self-Check:** If an Immich upgrade renames or removes a hooked method, the plugin logs a structured error and leaves the unmodified original class intact.
- **Deterministic vs Availability Errors:** Renderer returns HTTP `422 MEDIA_ERROR` for corrupt inputs or codec failures without tripping the circuit breaker, preserving Immich's built-in 3-tier transcode fallback (`hwaccel decode+encode` → `sw decode + hwaccel encode` → `CPU`).
- **Atomic Outputs:** All file writes target `<path>.irr.<rand>.tmp` before `fs.rename()`.
- **Bounded Resources:** Video uploads/downloads stream straight to/from disk; `SessionRegistry` enforces both max active session count and idle TTL disposal.
