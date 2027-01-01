# ADR 0001: ESM Preload Repository Seam Over Stock `immich-server`

## Status

Accepted

## Context

Immich v4.0.1's Extism/WASM plugin system (`WorkflowExecutionService`) only exposes workflow actions for albums, tags, and webhooks; it cannot intercept or fulfill core media jobs (`videoConversion`, `thumbnailGeneration`, `editor`, `metadataExtraction`). Meanwhile, image decoding and thumbnail generation run in-process via the native Rust N-API addon `@immich/native-core`, so CLI PATH shims (`ffmpeg`/`exiftool`) cannot cover image workloads.

## Decision

Attach to unmodified stock `ghcr.io/immich-app/immich-server` containers using Node.js ESM `NODE_OPTIONS=--import` and `module.register()` to wrap exactly three compiled modules:

1. `repositories/media.repository.js` (11 methods)
2. `repositories/metadata.repository.js` (`readTags`, `extractBinaryTag`; `writeTags` stays local)
3. `cores/storage.core.js` (`getVideoInterfaces`)

Pair this with a Startup Contract Self-Check that verifies every hooked prototype method exists before patching and fails safe to unmodified local execution on upstream API drift. On the remote renderer side, layer the Docker image directly on `ghcr.io/immich-app/immich-server:${IMMICH_VERSION}` and import Immich's own compiled repositories so `@immich/native-core`, `ffmpeg`, `ffprobe`, `thumbhash`, and `exiftool-vendored` remain 100% identical to upstream Immich.

## Consequences

- Zero forked Immich image, zero host-OS coupling, zero PostgreSQL/Redis exposure on the LAN.
- Upgrades require verifying the 14-method contract against new Immich releases (automated via `make verify-docker`); unexpected drift degrades safely to local execution rather than crashing `immich-server`.
